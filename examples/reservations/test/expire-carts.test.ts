import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CartService } from '@commerceworker/cart';
import { MemoryCommerceStore } from '@commerceworker/events/testing';
import { type Context, id } from '@commerceworker/util';
import { ManualClock } from '@commerceworker/util/testing';
import { expireCarts } from '../expire-carts.ts';

test('a worker yields its cursor as more carts become due and drains them on its next run', async () => {
  await using clock = new ManualClock();
  await using store = new MemoryCommerceStore(clock);
  await using carts = new CartService(store, { clock, ttlMs: 10 });
  const ctx: Context = { tenant: id('merchant'), correlation: id('expiry') };
  const signal = new AbortController().signal;
  const create = (cartId: string) =>
    carts.apply(
      { ctx, expected: 0, key: id('create') },
      cartId,
      { kind: 'create', currency: 'USD' },
      signal,
    );
  for (const cartId of ['a', 'b', 'c']) await create(cartId);
  clock.advance(5);
  await create('d');
  clock.advance(5);
  const budget = { pageSize: 1, maxPages: 2 };
  const { next: cursor, failures } = await expireCarts(carts, ctx, null, signal, budget);
  assert.ok(cursor);
  assert.deepEqual(failures, []);
  assert.equal((await carts.load(ctx, 'b', signal))?.status, 'expired');
  assert.equal((await carts.load(ctx, 'c', signal))?.status, 'open');
  assert.equal((await carts.load(ctx, 'd', signal))?.status, 'open');
  clock.advance(5);
  assert.deepEqual(await expireCarts(carts, ctx, cursor, signal, budget), {
    next: null,
    failures: [],
  });
  const audit = await store.read(ctx, null, 20, signal);
  assert.deepEqual(
    audit.items.filter((event) => event.type === 'cart.expire').map((event) => event.key.id),
    ['a', 'b', 'c', 'd'],
  );
  await assert.rejects(expireCarts(carts, ctx, null, AbortSignal.abort()), { code: 'aborted' });
  await assert.rejects(expireCarts(carts, ctx, null, signal, { maxPages: 0 }), RangeError);
});

test('a worker reports a cart it cannot expire and still drains the rest', async () => {
  await using clock = new ManualClock();
  await using store = new MemoryCommerceStore(clock);
  await using carts = new CartService(store, { clock, ttlMs: 10 });
  const ctx: Context = { tenant: id('merchant'), correlation: id('expiry') };
  const signal = new AbortController().signal;
  for (const cartId of ['a', 'broken', 'c'])
    await carts.apply(
      { ctx, expected: 0, key: id('create') },
      cartId,
      { kind: 'create', currency: 'USD' },
      signal,
    );
  const load = store.load.bind(store);
  store.load = async (scope, key, s) => {
    const row = await load(scope, key, s);
    return key.id === 'broken' && key.kind === 'cart' && row
      ? { ...row, value: { ...row.value, currency: 'usd' } }
      : row;
  };
  clock.advance(10);
  assert.deepEqual(await expireCarts(carts, ctx, null, signal, { pageSize: 1, maxPages: 5 }), {
    next: null,
    failures: [{ id: 'broken', code: 'invalid' }],
  });
  assert.equal((await carts.load(ctx, 'c', signal))?.status, 'expired');
});
