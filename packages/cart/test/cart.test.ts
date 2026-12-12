import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  type Cart,
  type CartCommand,
  CartService,
  decideCart,
  decodeCart,
} from '@commerceworker/cart';
import type { Command } from '@commerceworker/events';
import { MemoryCommerceStore } from '@commerceworker/events/testing';
import { type Context, id } from '@commerceworker/util';
import { ManualClock } from '@commerceworker/util/testing';

const ctx: Context = { tenant: id('shop'), correlation: id('test') },
  signal = new AbortController().signal;
const command = (key: string, expected: number): Command => ({ ctx, key: id(key), expected });
function setup() {
  const clock = new ManualClock();
  const store = new MemoryCommerceStore(clock);
  return { clock, store, service: new CartService(store, { clock, ttlMs: 10 }) };
}
const create = { kind: 'create', currency: 'USD' } as const;
const add = { kind: 'edit', edits: [{ kind: 'add', variantId: 'v', quantity: 2 }] } as const;
test('cart compare-and-set, exact replay and durable line high-water mark', async () => {
  const { service } = setup();
  const apply = (key: string, v: number, a: CartCommand) =>
    service.apply(command(key, v), 'cart', a, signal);
  assert.equal(await service.load(ctx, 'cart', signal), null);
  await apply('create', 0, create);
  const first = await apply('edit', 1, add);
  const concurrent = await Promise.allSettled([apply('a', 2, add), apply('b', 2, add)]);
  assert.equal(concurrent.filter((v) => v.status === 'fulfilled').length, 1);
  assert.deepEqual(await apply('edit', 1, add), first);
  await assert.rejects(apply('edit', 1, { kind: 'cancel' }), { code: 'idempotency' });
  const removed = await apply('remove', 3, {
    kind: 'edit',
    edits: [{ kind: 'remove', lineId: '1' }],
  });
  assert.equal(removed.lines[0]?.id, '2');
  const again = await apply('again', 4, add);
  assert.deepEqual(
    again.lines.map((l) => l.id),
    ['2', '3'],
  );
  await assert.rejects(
    apply('stale', 5, {
      kind: 'edit',
      edits: [
        { kind: 'set', lineId: '2', quantity: 8 },
        { kind: 'remove', lineId: '1' },
      ],
    }),
  );
  assert.deepEqual(await service.load(ctx, 'cart', signal), again);
  assert.equal(await service.load({ ...ctx, tenant: id('other') }, 'cart', signal), null);
  const updated = await apply('set', 5, {
    kind: 'edit',
    edits: [{ kind: 'set', lineId: '2', quantity: 8 }],
  });
  assert.equal(updated.lines[0]?.quantity, 8);
});
test('cart retries verify the requested edits and checkout lock after conversion', async () => {
  const { store, service } = setup();
  const apply = (k: string, v: number, a: CartCommand) =>
    service.apply(command(k, v), 'x', a, signal);
  const start = () => apply('create', 0, create);
  const created = await start();
  await apply('seed', 1, { kind: 'edit', edits: [...add.edits, ...add.edits] });
  const edit = () =>
    apply('edit', 2, {
      kind: 'edit',
      edits: [
        { kind: 'add', variantId: 'book', quantity: 3 },
        { kind: 'set', lineId: '1', quantity: 4 },
        { kind: 'remove', lineId: '2' },
        { kind: 'add', variantId: 'download', quantity: 1 },
      ],
    });
  const edited = await edit();
  const lock = () => apply('lock', 3, { kind: 'lock', checkoutId: 'checkout', quotedVersion: 3 });
  const locked = await lock();
  const convert = () => apply('convert', 4, { kind: 'convert', checkoutId: 'checkout' });
  const converted = await convert();
  const checkpoint = (await store.read(ctx, null, 100, signal)).checkpoint;
  const lookup = store.receipt.bind(store);
  const mismatches: readonly (readonly [() => Promise<Cart>, Cart])[] = [
    [start, { ...created, currency: 'EUR' }],
    [edit, { ...edited, lines: edited.lines.map((line) => ({ ...line, quantity: 1 })) }],
    [edit, { ...edited, lines: [...edited.lines, { id: '2', variantId: 'v', quantity: 2 }] }],
    [
      edit,
      {
        ...edited,
        lines: edited.lines.map((line) =>
          line.id === '4' ? { ...line, variantId: 'other' } : line,
        ),
      },
    ],
    [lock, { ...locked, checkoutId: 'other' }],
    [lock, { ...locked, quotedVersion: 1 }],
    [convert, { ...converted, status: 'locked' }],
    [convert, { ...converted, checkoutId: 'other' }],
  ];
  for (const [retry, result] of mismatches) {
    store.receipt = async (...args) => {
      const receipt = await lookup(...args);
      return receipt && { ...receipt, result };
    };
    await assert.rejects(retry(), { code: 'invalid' });
  }
  store.receipt = lookup;
  assert.deepEqual(await edit(), edited);
  assert.deepEqual(await lock(), locked);
  assert.deepEqual(await service.load(ctx, 'x', signal), converted);
  assert.deepEqual((await store.read(ctx, checkpoint, 100, signal)).items, []);
});
test('cart lock pins quote version and checkout identity through expiry', async () => {
  const { service, clock } = setup();
  const apply = (k: string, v: number, a: CartCommand) =>
    service.apply(command(k, v), 'x', a, signal);
  await apply('c', 0, create);
  const open = await apply('e', 1, add);
  await assert.rejects(apply('bad', 2, { kind: 'lock', checkoutId: 'co', quotedVersion: 1 }));
  const locked = await apply('lock', 2, { kind: 'lock', checkoutId: 'co', quotedVersion: 2 });
  assert.throws(() => decideCart(locked, { kind: 'unlock', checkoutId: 'other' }, 0));
  assert.equal(decideCart(locked, { kind: 'convert', checkoutId: 'co' }, 9).status, 'converted');
  assert.equal(decideCart(locked, { kind: 'unlock', checkoutId: 'co' }, 9).status, 'open');
  assert.equal(decideCart(open, { kind: 'cancel' }, 9).status, 'cancelled');
  assert.equal(decideCart(open, { kind: 'expire' }, 10).status, 'expired');
  clock.advance(10);
  await assert.rejects(apply('late', 3, { kind: 'convert', checkoutId: 'co' }));
  const expired = await apply('unlock', 3, { kind: 'unlock', checkoutId: 'co' });
  assert.equal(expired.status, 'expired');
  assert.deepEqual(
    await apply('lock', 2, { kind: 'lock', checkoutId: 'co', quotedVersion: 2 }),
    locked,
  );
  for (const a of [add, { kind: 'cancel' }, { kind: 'expire' }] as const)
    assert.throws(() => decideCart(expired, a, 11));
  assert.throws(() => decodeCart({ ...expired, schema: 'unknown' }));
});

test('cart expiry pages survive marker removal and overlapping workers record one expiry', async () => {
  const { service, store, clock } = setup();
  const other: Context = { ...ctx, tenant: id('other') };
  for (const key of ['a', 'b', 'c']) await service.apply(command('expire', 0), key, create, signal);
  await service.apply({ ...command('create', 0), ctx: other }, 'a', create, signal);
  await service.apply(command('add', 1), 'c', add, signal);
  await service.apply(
    command('lock', 2),
    'c',
    { kind: 'lock', checkoutId: 'co', quotedVersion: 2 },
    signal,
  );
  assert.deepEqual(await service.expire(ctx, null, 1, signal), {
    items: [],
    failures: [],
    next: null,
  });
  clock.advance(10);
  const batches = await Promise.all([
    service.expire(ctx, null, 1, signal),
    service.expire(ctx, null, 1, signal),
  ]);
  assert.ok(batches[0].next);
  assert.deepEqual(batches[0].items, ['a']);
  assert.equal(batches[1].next, batches[0].next);
  assert.deepEqual(await service.expire(ctx, batches[0].next, 1, signal), {
    items: ['b'],
    failures: [],
    next: null,
  });
  assert.deepEqual(await service.expire(ctx, null, 1, signal), {
    items: [],
    failures: [],
    next: null,
  });
  const audit = await store.read(ctx, null, 50, signal);
  assert.deepEqual(
    audit.items.filter((event) => event.type === 'cart.expire').map((event) => event.key.id),
    ['a', 'b'],
  );
  assert.equal((await service.load(ctx, 'c', signal))?.status, 'locked');
  assert.equal((await service.load(other, 'a', signal))?.status, 'open');
  await assert.rejects(service.expire(ctx, null, 101, signal));
});

test('an expiry sweep skips a cart another command expires after its version check', async () => {
  const { service, store, clock } = setup();
  await service.apply(command('create', 0), 'basket', create, signal);
  clock.advance(10);
  await using worker = new CartService(
    {
      due: store.due.bind(store),
      load: store.load.bind(store),
      receipt: store.receipt.bind(store),
      commit: async (ctx, change, active) => {
        await service.apply(command('manual', 1), 'basket', { kind: 'expire' }, active);
        return store.commit(ctx, change, active);
      },
    },
    { clock },
  );
  assert.deepEqual(await worker.expire(ctx, null, 1, signal), {
    items: [],
    failures: [],
    next: null,
  });
  const audit = await store.read(ctx, null, 10, signal);
  assert.equal(audit.items.filter((event) => event.type === 'cart.expire').length, 1);
});

test('conversion rejects an inconsistent stored cart lock before committing', async () => {
  const { service, store } = setup();
  const apply = (key: string, version: number, action: CartCommand) =>
    service.apply(command(key, version), 'cart', action, signal);
  await apply('create', 0, create);
  await apply('add', 1, add);
  const locked = await apply('lock', 2, { kind: 'lock', checkoutId: 'checkout', quotedVersion: 2 });
  const convert = () => apply('convert', 3, { kind: 'convert', checkoutId: 'checkout' });
  const checkpoint = (await store.read(ctx, null, 100, signal)).checkpoint;
  const load = store.load.bind(store);
  for (const patch of [{ quotedVersion: 1 }, { lines: [] }]) {
    store.load = async (...args) => {
      const row = await load(...args);
      return row && { ...row, value: { ...locked, ...patch } };
    };
    await assert.rejects(convert(), { code: 'invalid' });
    assert.deepEqual((await store.read(ctx, checkpoint, 100, signal)).items, []);
  }
  store.load = load;
  assert.deepEqual(await service.load(ctx, 'cart', signal), locked);
  const converted = await convert();
  assert.equal(converted.quotedVersion, 2);
  assert.equal(converted.status, 'converted');
  assert.deepEqual(await convert(), converted);
});

test('cancelling an open cart removes expiry and replays a single cancellation', async () => {
  const { clock, store, service } = setup();
  await service.apply(command('create', 0), 'cart', create, signal);
  const cancel = () => service.apply(command('cancel', 1), 'cart', { kind: 'cancel' }, signal);
  const result = await cancel();
  assert.equal(result.status, 'cancelled');
  clock.advance(10);
  assert.deepEqual(await cancel(), result);
  assert.deepEqual((await store.due(ctx, { queue: 'cart_expiry' }, signal)).items, []);
  assert.equal(
    (await store.read(ctx, null, 100, signal)).items.filter((e) => e.type === 'cart.cancel').length,
    1,
  );
});
