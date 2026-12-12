import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Command, CommerceStore } from '@commerceworker/events';
import { MemoryCommerceStore } from '@commerceworker/events/testing';
import {
  decideSettlement,
  type HoldLine,
  type HoldRequest,
  type InventoryLimits,
  InventoryService,
  type Settlement,
} from '@commerceworker/inventory';
import { CommerceError, type Context, id } from '@commerceworker/util';
import { ManualClock } from '@commerceworker/util/testing';

const ctx: Context = { tenant: id('shop'), correlation: id('trace') };
const signal = new AbortController().signal;
const c = (key: string, expected = 0): Command => ({ ctx, key: id(key), expected });
const ref = { location: 'west', sku: 'a' };
function setup(limits: InventoryLimits = {}) {
  const clock = new ManualClock();
  const store = new MemoryCommerceStore(clock);
  return { clock, store, inv: new InventoryService(store, clock, { ttlMs: 5, ...limits }) };
}
function hold(reservationId: string, quantity = 1, lines = 1): HoldRequest {
  return {
    id: reservationId,
    checkoutId: 'checkout',
    lines: Array.from({ length: lines }, (_, i) => ({
      kind: 'physical' as const,
      ...ref,
      lineId: `l${i}`,
      quantity,
    })),
  };
}
function wrap(store: MemoryCommerceStore, patch: Partial<CommerceStore>): CommerceStore {
  return {
    load: store.load.bind(store),
    receipt: store.receipt.bind(store),
    due: store.due.bind(store),
    commit: store.commit.bind(store),
    ...patch,
  };
}
const isInvalid = (error: unknown) => error instanceof CommerceError && error.code === 'invalid';

test('cancellation rejects every inventory operation and stops a sweep', async () => {
  const { inv, store, clock } = setup();
  const aborted = AbortSignal.abort();
  for (const call of [
    () => inv.load(ctx, 'r', aborted),
    () => inv.level(ctx, ref, aborted),
    () => inv.adjust(c('seed'), ref, 1, aborted),
    () => inv.reserve(c('hold'), hold('r'), aborted),
    () => inv.settle(c('x', 1), { kind: 'expire', id: 'r' }, aborted),
    () => inv.prepareReserve(c('hold'), hold('r'), aborted),
    () => inv.expireOne(ctx, 'r', aborted),
    () => inv.expire(ctx, null, 1, aborted),
  ])
    await assert.rejects(call(), { code: 'aborted' });
  await inv.adjust(c('seed'), ref, 1, signal);
  await inv.reserve(c('hold'), hold('r'), signal);
  clock.advance(5);
  const stop = new AbortController();
  const worker = new InventoryService(
    wrap(store, {
      commit: async (scope, change, s) => {
        stop.abort();
        return store.commit(scope, change, s);
      },
    }),
    clock,
  );
  await assert.rejects(worker.expire(ctx, null, 1, stop.signal), { code: 'aborted' });
  const record = { kind: 'reservation_expiry_failure', id: 'r' };
  assert.equal(await store.load(ctx, record, signal), null);
  assert.equal((await inv.load(ctx, 'r', signal))?.state, 'held');
});

test('maxSweep bounds expiry pages and a limit above it is invalid', async () => {
  const { inv, clock } = setup({ maxSweep: 2 });
  await inv.adjust(c('seed'), ref, 3, signal);
  for (const name of ['a', 'b', 'c']) await inv.reserve(c('hold'), hold(name), signal);
  clock.advance(5);
  for (const limit of [3, 0, 1.5])
    await assert.rejects(inv.expire(ctx, null, limit, signal), { code: 'invalid' });
  const page = await inv.expire(ctx, null, 2, signal);
  assert.deepEqual(page, { items: ['a', 'b'], failures: [], next: page.next });
  assert.ok(page.next);
  assert.deepEqual((await inv.expire(ctx, page.next, 2, signal)).items, ['c']);
});

test('an allocation prepared before expiry fails when committed at the deadline', async () => {
  const { inv, store, clock } = setup();
  await inv.adjust(c('seed'), ref, 1, signal);
  await inv.reserve(c('hold'), hold('r'), signal);
  clock.advance(4);
  const late = new InventoryService(
    wrap(store, {
      commit: async (scope, change, s) => {
        clock.advance(1);
        return store.commit(scope, change, s);
      },
    }),
    clock,
  );
  await assert.rejects(
    late.settle(
      c('alloc', 1),
      { kind: 'allocate', id: 'r', checkoutId: 'checkout', orderId: 'o' },
      signal,
    ),
    { code: 'expired' },
  );
  assert.equal((await inv.load(ctx, 'r', signal))?.state, 'held');
  assert.equal((await inv.level(ctx, ref, signal))?.allocated, 0);
  assert.deepEqual((await inv.expire(ctx, null, 1, signal)).items, ['r']);
});

test('zero and negative quantities are invalid in holds, dispatches and adjustments', async () => {
  const { inv } = setup();
  await inv.adjust(c('seed'), ref, 5, signal);
  for (const quantity of [0, -1, 1.5])
    await assert.rejects(inv.reserve(c('quantity'), hold('r', quantity), signal), {
      code: 'invalid',
    });
  await assert.rejects(inv.adjust(c('zero', 1), ref, 0, signal), { code: 'invalid' });
  const held = await inv.reserve(c('hold'), hold('r', 2), signal);
  await inv.settle(
    c('alloc', 1),
    { kind: 'allocate', id: 'r', checkoutId: 'checkout', orderId: 'o' },
    signal,
  );
  for (const quantity of [0, -1])
    await assert.rejects(
      inv.settle(
        c('ship', 2),
        {
          kind: 'dispatch',
          id: 'r',
          orderId: 'o',
          lines: [{ lineId: 'l0', location: 'west', quantity }],
        },
        signal,
      ),
      { code: 'invalid' },
    );
  assert.equal(held.slices[0]?.quantity, 2);
});

test('maxKeys of exactly 100 admits two lines per stock key and rejects a 101st key', async () => {
  const { inv } = setup({ maxLines: 202 });
  const lines: HoldLine[] = [];
  for (let i = 0; i < 100; i++) {
    const sku = `s${i}`;
    await inv.adjust(c(`seed_${i}`), { location: 'site', sku }, 2, signal);
    for (const lineId of [`a${i}`, `b${i}`])
      lines.push({ kind: 'physical', location: 'site', sku, lineId, quantity: 1 });
  }
  const reservation = await inv.reserve(c('max'), { id: 'max', checkoutId: 'c', lines }, signal);
  assert.equal(reservation.slices.length, 200);
  assert.equal(
    (
      await inv.settle(
        c('alloc', 1),
        { kind: 'allocate', id: 'max', checkoutId: 'c', orderId: 'o' },
        signal,
      )
    ).state,
    'allocated',
  );
  const extra = [
    ...lines,
    { kind: 'physical', location: 'site', sku: 'new', lineId: 'z', quantity: 1 },
  ];
  await assert.rejects(
    inv.reserve(c('over'), { id: 'over', checkoutId: 'c', lines: extra as HoldLine[] }, signal),
    { code: 'capacity' },
  );
});

test('lowering limits keeps stored stock and reservations readable', async () => {
  const { inv, store, clock } = setup({ maxLines: 3, maxQuantity: 50, maxLiveSlices: 3 });
  await inv.adjust(c('seed'), ref, 200, signal);
  await inv.reserve(c('hold'), hold('big', 50, 3), signal);
  const strict = new InventoryService(store, clock, {
    ttlMs: 5,
    maxLines: 1,
    maxQuantity: 5,
    maxLiveSlices: 1,
  });
  assert.equal((await strict.load(ctx, 'big', signal))?.slices.length, 3);
  assert.equal((await strict.level(ctx, ref, signal))?.held, 150);
  await assert.rejects(strict.reserve(c('more'), hold('more', 1), signal), { code: 'capacity' });
  await assert.rejects(strict.reserve(c('qty'), hold('qty', 50), signal), { code: 'invalid' });
  const released = await strict.settle(
    c('release', 1),
    { kind: 'release', id: 'big', checkoutId: 'checkout' },
    signal,
  );
  assert.equal(released.state, 'released');
  assert.equal((await strict.level(ctx, ref, signal))?.held, 0);
  assert.equal((await strict.reserve(c('small'), hold('small', 5), signal)).state, 'held');
});

test('one undecodable reservation is reported, backed off and parked without blocking the sweep', async () => {
  const { inv, store, clock } = setup({ expiryBackoffMs: 100, maxExpiryFailures: 2 });
  await inv.adjust(c('seed'), ref, 3, signal);
  for (const name of ['a', 'bad', 'c']) await inv.reserve(c('hold'), hold(name), signal);
  const load = store.load.bind(store);
  store.load = async (scope, key, s) => {
    const row = await load(scope, key, s);
    return key.kind === 'reservation' && key.id === 'bad' && row
      ? { ...row, value: { ...row.value, state: 'unknown' } }
      : row;
  };
  clock.advance(5);
  assert.deepEqual(await inv.expire(ctx, null, 10, signal), {
    items: ['a', 'c'],
    failures: [{ id: 'bad', code: 'invalid' }],
    next: null,
  });
  assert.deepEqual(await inv.expire(ctx, null, 10, signal), {
    items: [],
    failures: [],
    next: null,
  });
  clock.advance(100);
  assert.deepEqual((await inv.expire(ctx, null, 10, signal)).failures, [
    { id: 'bad', code: 'invalid' },
  ]);
  const record = await store.load(ctx, { kind: 'reservation_expiry_failure', id: 'bad' }, signal);
  assert.deepEqual(record?.value, {
    target: 'bad',
    failures: 2,
    code: 'invalid',
    parked: true,
    dueAt: null,
  });
  clock.advance(86_400_000);
  assert.deepEqual((await inv.expire(ctx, null, 10, signal)).failures, []);
  assert.equal((await inv.level(ctx, ref, signal))?.held, 1);
});

test('repeated expiry conflicts become a per-item failure while the page advances', async () => {
  const { inv, store, clock } = setup();
  await inv.adjust(c('seed'), ref, 2, signal);
  for (const name of ['a', 'b']) await inv.reserve(c('hold'), hold(name), signal);
  clock.advance(5);
  let deliveries = 0;
  const worker = new InventoryService(
    wrap(store, {
      commit: async (scope, change, s) => {
        if (
          change.operation.namespace === 'reservation_expiry' &&
          change.operation.target.id === 'a'
        ) {
          const stock = await inv.level(ctx, ref, signal);
          await inv.adjust(c(`delivery_${++deliveries}`, stock!.version), ref, 1, signal);
        }
        return store.commit(scope, change, s);
      },
    }),
    clock,
  );
  const page = await worker.expire(ctx, null, 10, signal);
  assert.deepEqual(page.items, ['b']);
  assert.deepEqual(page.failures, [{ id: 'a', code: 'conflict' }]);
  assert.equal((await inv.load(ctx, 'a', signal))?.state, 'held');
});

test('malformed holds and settlements are invalid commerce errors, never type errors', async () => {
  const { inv } = setup();
  await inv.adjust(c('seed'), ref, 1, signal);
  const getter = Object.defineProperty({ id: 'r', checkoutId: 'c' }, 'lines', {
    enumerable: true,
    get: () => [],
  });
  for (const request of [
    null,
    getter,
    { id: 'r', checkoutId: 'c', lines: null },
    { id: 'r', checkoutId: 'c', lines: [null] },
    { id: 'r', checkoutId: 'c', lines: [{ kind: 'gift', lineId: 'a', quantity: 1 }] },
  ])
    await assert.rejects(
      inv.reserve(c('bad'), request as unknown as HoldRequest, signal),
      isInvalid,
    );
  const held = await inv.reserve(c('hold'), hold('r'), signal);
  for (const action of [
    null,
    { kind: 'bogus', id: 'r' },
    { kind: 'expire', id: 'r', extra: 1 },
    { kind: 'dispatch', id: 'r', orderId: 'o', lines: null },
    { kind: 'dispatch', id: 'r', orderId: 'o', lines: [null] },
  ]) {
    assert.throws(() => decideSettlement(held, action as unknown as Settlement, 0), isInvalid);
    await assert.rejects(
      inv.settle(c('bad', 1), action as unknown as Settlement, signal),
      isInvalid,
    );
  }
});

test('the constructor rejects incoherent or unknown limits', () => {
  const clock = new ManualClock();
  const store = new MemoryCommerceStore(clock);
  for (const limits of [
    { maxLiveSlices: 601 },
    { maxLines: 251 },
    { maxKeys: 501 },
    { maxLines: 250, maxKeys: 262 },
    { maxQuantity: 1_000_001 },
    { maxSweep: 1001 },
    { maxExpiryFailures: 0 },
    { ttlMs: 0 },
    { maxSlices: 5 },
  ])
    assert.throws(() => new InventoryService(store, clock, limits as InventoryLimits), RangeError);
  assert.ok(
    new InventoryService(store, clock, { maxLines: 250, maxKeys: 261, maxLiveSlices: 600 }),
  );
});

test('the configured per-hold line limit is readable', () => {
  const clock = new ManualClock();
  const store = new MemoryCommerceStore(clock);
  assert.equal(new InventoryService(store, clock).maxLines, 100);
  assert.equal(new InventoryService(store, clock, { maxLines: 7 }).maxLines, 7);
});
