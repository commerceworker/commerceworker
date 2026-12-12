import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CartService } from '@commerce-primitives/cart';
import {
  type ChangeSet,
  type Command,
  type CommerceStore,
  commandDigest,
} from '@commerce-primitives/events';
import { MemoryCommerceStore } from '@commerce-primitives/events/testing';
import { InventoryService } from '@commerce-primitives/inventory';
import { type Context, id } from '@commerce-primitives/util';
import { ManualClock } from '@commerce-primitives/util/testing';
import { placeHold } from '../place-hold.ts';

const ctx: Context = { tenant: id('shop'), correlation: id('trace') },
  signal = new AbortController().signal;
function command(key: string, expected: number): Command {
  return { key: id(key), ctx, expected };
}
function intercept(store: MemoryCommerceStore, commit: CommerceStore['commit']): CommerceStore {
  return {
    load: store.load.bind(store),
    receipt: store.receipt.bind(store),
    due: store.due.bind(store),
    commit,
  };
}
test('a competing stock write rolls back the combined cart lock and reserve', async () => {
  const clock = new ManualClock();
  const store = new MemoryCommerceStore(clock);
  const inv = new InventoryService(store, clock),
    cart = new CartService(store, { clock });
  await cart.apply(command('create', 0), 'cart', { kind: 'create', currency: 'USD' }, signal);
  await cart.apply(
    command('add', 1),
    'cart',
    { kind: 'edit', edits: [{ kind: 'add', variantId: 'item', quantity: 1 }] },
    signal,
  );
  const ref = { sku: 'item', location: 'shop' };
  await inv.adjust(command('seed', 0), ref, 1, signal);
  const competing = intercept(store, async (ctx, change, s) => {
    await inv.adjust(command('receive', 1), ref, 1, s);
    return store.commit(ctx, change, s);
  });
  await assert.rejects(
    placeHold(
      competing,
      new InventoryService(competing, clock),
      clock,
      command('start', 2),
      'cart',
      'checkout',
      'shop',
      signal,
    ),
    { code: 'conflict' },
  );
  assert.equal((await cart.load(ctx, 'cart', signal))?.status, 'open');
  assert.equal(await inv.load(ctx, 'checkout', signal), null);
  const placed = await placeHold(
    store,
    inv,
    clock,
    command('start', 2),
    'cart',
    'checkout',
    'shop',
    signal,
  );
  assert.deepEqual(
    await placeHold(store, inv, clock, command('start', 2), 'cart', 'checkout', 'shop', signal),
    placed,
  );
  assert.equal((await cart.load(ctx, 'cart', signal))?.status, 'locked');
  assert.equal((await inv.level(ctx, ref, signal))?.held, 1);
});
test('a hold accepted for allocation before expiry loses at the commit deadline', async () => {
  const clock = new ManualClock(10);
  const store = new MemoryCommerceStore(clock);
  const inv = new InventoryService(store, clock, { ttlMs: 5 });
  const ref = { sku: 'item', location: 'shop' };
  await inv.adjust(command('seed', 0), ref, 1, signal);
  await inv.reserve(
    command('reserve', 0),
    { checkoutId: 'c', id: 'r', lines: [{ kind: 'physical', ...ref, lineId: 'a', quantity: 1 }] },
    signal,
  );
  const c = command('alloc', 1),
    decision = await inv.prepareSettlement(
      c,
      { id: 'r', kind: 'allocate', orderId: 'order', checkoutId: 'c' },
      signal,
    );
  const { tenant, ...change } = decision.change;
  assert.equal(tenant, ctx.tenant);
  const batch: ChangeSet = {
    ...change,
    operation: { key: c.key, namespace: 'order', target: { kind: 'order', id: 'order' } },
    result: decision.result,
    digest: await commandDigest({ order: 'order' }, signal),
  };
  clock.advance(5);
  await assert.rejects(store.commit(ctx, batch, signal), { code: 'expired' });
  await Promise.all([inv.expireOne(ctx, 'r', signal), inv.expireOne(ctx, 'r', signal)]);
  assert.equal((await inv.level(ctx, ref, signal))?.held, 0);
  assert.equal((await inv.load(ctx, 'r', signal))?.state, 'expired');
});
test('post-commit reply loss recovers the original receipt', async () => {
  const clock = new ManualClock();
  const store = new MemoryCommerceStore(clock);
  const broken = intercept(store, async (ctx, change, s) => {
    await store.commit(ctx, change, s);
    throw Error('lost reply');
  });
  const cart = new CartService(broken, { clock }),
    c = command('create', 0);
  const created = await cart.apply(c, 'cart', { kind: 'create', currency: 'JPY' }, signal);
  assert.deepEqual(
    await new CartService(store, { clock }).apply(
      c,
      'cart',
      { kind: 'create', currency: 'JPY' },
      signal,
    ),
    created,
  );
  assert.equal((await store.read(ctx, null, 50, signal)).items.length, 1);
});

test('overall cart deadline cancels a slow store and leaves no write', async () => {
  const clock = new ManualClock();
  const store = new MemoryCommerceStore(clock);
  const entered = Promise.withResolvers<void>();
  const adapter: CommerceStore = {
    ...intercept(store, store.commit.bind(store)),
    receipt: async (_ctx, _op, s) => {
      entered.resolve();
      await clock.sleep(100, s);
      return null;
    },
  };
  const cart = new CartService(adapter, { clock, timeoutMs: 5, storeTimeoutMs: 50 });
  const pending = cart.apply(command('c', 0), 'x', { kind: 'create', currency: 'USD' }, signal);
  await entered.promise;
  clock.advance(5);
  await assert.rejects(pending, { code: 'timeout' });
  assert.equal(await store.load(ctx, { kind: 'cart', id: 'x' }, signal), null);
  await cart[Symbol.asyncDispose]();
  await store.close();
  await clock.close();
});
