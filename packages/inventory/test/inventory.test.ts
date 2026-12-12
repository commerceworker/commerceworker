import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Command } from '@commerce-primitives/events';
import { MemoryCommerceStore } from '@commerce-primitives/events/testing';
import {
  availableStock,
  decideSettlement,
  type HoldRequest,
  InsufficientStockError,
  InventoryBusyError,
  InventoryService,
  remainingReservationQuantity,
  verifyPurchaseStock,
} from '@commerce-primitives/inventory';
import { type Context, id } from '@commerce-primitives/util';
import { ManualClock } from '@commerce-primitives/util/testing';

const ctx: Context = { tenant: id('shop'), correlation: id('trace') };
const signal = new AbortController().signal;
const c = (key: string, expected = 0): Command => ({ ctx, key: id(key), expected });
const ref = { location: 'west', sku: 'a' };
function setup() {
  const clock = new ManualClock();
  const store = new MemoryCommerceStore(clock);
  return { clock, store, inv: new InventoryService(store, clock, { ttlMs: 5 }) };
}
function hold(key: string, quantity = 1): HoldRequest {
  return {
    id: key,
    checkoutId: 'checkout',
    lines: [
      { kind: 'physical', ...ref, lineId: 'a', quantity },
      { kind: 'digital', lineId: 'download', quantity: 2 },
    ],
  };
}
test('last-unit race and tenant isolation, restart and replay', async () => {
  const { inv, store, clock } = setup();
  assert.equal(await inv.level(ctx, ref, signal), null);
  await inv.adjust(c('start'), ref, 1, signal);
  const both = await Promise.allSettled(
    ['a', 'b'].map((r) => inv.reserve(c('buy'), hold(r), signal)),
  );
  const ok = both.filter((r) => r.status === 'fulfilled');
  assert.equal(ok.length, 1);
  const r = ok[0]!.value;
  assert.equal(r.slices.length, 1);
  assert.equal(r.slices[0]?.quantity, 1);
  assert.deepEqual(
    await new InventoryService(store, clock).reserve(c('buy'), hold(r.id), signal),
    r,
  );
  await assert.rejects(inv.reserve(c('buy'), hold(r.id, 2), signal), { code: 'idempotency' });
  assert.equal(await inv.level({ ...ctx, tenant: id('other') }, ref, signal), null);
  assert.equal(await inv.load({ ...ctx, tenant: id('other') }, r.id, signal), null);
  await assert.rejects(inv.adjust(c('reduce', 2), ref, -1, signal));
  await assert.rejects(
    inv.reserve(c('another'), hold('new'), signal),
    (e) => e instanceof InsufficientStockError && e.lines[0] === 'a',
  );
});
test('hold and dispatch retries validate their historical reservation results', async () => {
  const { inv, store } = setup();
  await inv.adjust(c('seed'), ref, 4, signal);
  const request = hold('r', 4);
  const reserve = () => inv.reserve(c('hold'), request, signal);
  const original = await reserve();
  const allocate = () =>
    inv.settle(
      c('allocate', 1),
      { kind: 'allocate', id: 'r', checkoutId: 'checkout', orderId: 'order' },
      signal,
    );
  const allocation = await allocate();
  const action = {
    kind: 'dispatch' as const,
    id: 'r',
    orderId: 'order',
    lines: [{ lineId: 'a', location: 'west', quantity: 2 }],
  };
  const dispatch = () => inv.settle(c('ship', 2), action, signal);
  const partial = await dispatch();
  await inv.settle(c('finish', 3), action, signal);
  const checkpoint = (await store.read(ctx, null, 100, signal)).checkpoint;
  const lookup = store.receipt.bind(store);
  for (const [retry, result] of [
    [reserve, { ...original, checkoutId: 'other' }],
    [reserve, { ...original, slices: [] }],
    [
      reserve,
      { ...original, slices: original.slices.map((slice) => ({ ...slice, sku: 'other' })) },
    ],
    [allocate, { ...allocation, orderId: 'other' }],
    [allocate, { ...allocation, slices: partial.slices }],
    [dispatch, { ...partial, slices: partial.slices.map((slice) => ({ ...slice, consumed: 1 })) }],
    [
      dispatch,
      { ...partial, slices: partial.slices.map((slice) => ({ ...slice, location: 'east' })) },
    ],
  ] as const) {
    store.receipt = async (...args) => {
      const receipt = await lookup(...args);
      return receipt && { ...receipt, result };
    };
    await assert.rejects(retry(), { code: 'invalid' });
  }
  store.receipt = lookup;
  assert.deepEqual(await reserve(), original);
  assert.deepEqual(await allocate(), allocation);
  assert.deepEqual(await dispatch(), partial);
  assert.equal((await inv.level(ctx, ref, signal))?.onHand, 0);
  assert.deepEqual((await store.read(ctx, checkpoint, 100, signal)).items, []);
});
test('release and expiry receipts preserve checkout ownership and the terminal outcome', async () => {
  const { inv, store, clock } = setup();
  await inv.adjust(c('seed'), ref, 2, signal);
  const held = await inv.reserve(c('hold'), hold('early'), signal);
  await inv.reserve(c('hold'), hold('late'), signal);
  const release = () =>
    inv.settle(c('release', 1), { kind: 'release', id: 'early', checkoutId: 'checkout' }, signal);
  const expire = () => inv.settle(c('expire', 1), { kind: 'expire', id: 'late' }, signal);
  const released = await release();
  clock.advance(5);
  const expired = await expire();
  const lookup = store.receipt.bind(store);
  for (const [retry, result] of [
    [release, { ...released, checkoutId: 'other' }],
    [release, { ...held, version: 2 }],
    [expire, { ...expired, state: 'released' as const }],
  ] as const) {
    store.receipt = async (...args) => {
      const receipt = await lookup(...args);
      return receipt && { ...receipt, result };
    };
    await assert.rejects(retry(), { code: 'invalid' });
  }
  store.receipt = lookup;
  assert.deepEqual(await release(), released);
  assert.deepEqual(await expire(), expired);
});
test('multi-location shortage rolls back and partial dispatch conserves stock', async () => {
  const { inv, clock } = setup();
  const east = { ...ref, location: 'east' };
  await inv.adjust(c('start'), ref, 3, signal);
  const req = {
    ...hold('r', 3),
    lines: [
      ...hold('r', 3).lines,
      { kind: 'physical' as const, ...east, lineId: 'a', quantity: 2 },
    ],
  };
  await assert.rejects(inv.reserve(c('reserve'), req, signal), InsufficientStockError);
  assert.equal((await inv.level(ctx, ref, signal))?.held, 0);
  await inv.adjust(c('start'), east, 2, signal);
  await inv.reserve(c('reserve'), req, signal);
  await assert.rejects(
    inv.settle(
      c('allocate', 1),
      { kind: 'allocate', id: 'r', checkoutId: 'other', orderId: 'o' },
      signal,
    ),
  );
  const allocated = await inv.settle(
    c('allocate', 1),
    { kind: 'allocate', id: 'r', checkoutId: 'checkout', orderId: 'o' },
    signal,
  );
  clock.advance(100);
  assert.equal(allocated.state, 'allocated');
  assert.deepEqual((await inv.expire(ctx, null, 5, signal)).items, []);
  const dispatch = {
    kind: 'dispatch' as const,
    id: 'r',
    orderId: 'o',
    lines: [
      { lineId: 'a', location: 'east', quantity: 2 },
      { lineId: 'a', location: 'west', quantity: 1 },
    ],
  };
  const partial = await inv.settle(c('ship', 2), dispatch, signal);
  assert.equal(partial.state, 'allocated');
  assert.deepEqual(
    Object.fromEntries(
      partial.slices.map((slice) => [slice.location, remainingReservationQuantity(slice)]),
    ),
    { east: 0, west: 2 },
  );
  assert.equal((await inv.level(ctx, ref, signal))?.onHand, 2);
  const west = await inv.level(ctx, ref, signal);
  assert.equal(west?.allocated, 2);
  assert.deepEqual(await inv.settle(c('ship', 2), dispatch, signal), partial);
  assert.equal(
    decideSettlement(
      partial,
      { ...dispatch, lines: [{ lineId: 'a', location: 'west', quantity: 2 }] },
      100,
    ).state,
    'consumed',
  );
  await assert.rejects(
    inv.settle(c('wrong', 3), { kind: 'release', id: 'r', checkoutId: 'checkout' }, signal),
  );
  const release = await inv.settle(
    c('release', 3),
    { kind: 'release', id: 'r', checkoutId: 'checkout', orderId: 'o' },
    signal,
  );
  assert.ok(release.slices.every((slice) => remainingReservationQuantity(slice) === 0));
  assert.equal(
    release.slices.reduce((n, l) => n + l.consumed + l.released, 0),
    5,
  );
  assert.equal((await inv.level(ctx, ref, signal))?.allocated, 0);
  assert.deepEqual((await inv.level(ctx, east, signal))?.holds, []);
});
test('expired holds provide a retry continuation and sweeping respects the exact deadline', async () => {
  const { inv, clock } = setup();
  await inv.adjust(c('seed'), ref, 3, signal);
  for (const name of ['a', 'b']) await inv.reserve(c('buy'), hold(name), signal);
  clock.advance(4);
  assert.equal(await inv.expireOne(ctx, 'a', signal), false);
  clock.advance(1);
  await assert.rejects(
    inv.reserve(c('next'), hold('new'), signal),
    (err) => err instanceof InventoryBusyError && err.reservationId === 'a',
  );
  await assert.rejects(
    inv.settle(
      c('alloc', 1),
      { kind: 'allocate', id: 'a', checkoutId: 'checkout', orderId: 'o' },
      signal,
    ),
  );
  const page = await inv.expire(ctx, null, 1, signal);
  assert.equal(page.items.length, 1);
  assert.ok(page.next);
  assert.equal((await inv.expire(ctx, page.next, 1, signal)).items.length, 1);
  assert.equal((await inv.level(ctx, ref, signal))?.held, 0);
  assert.equal(await inv.expireOne(ctx, 'a', signal), false);
  await inv.reserve(c('next'), hold('new'), signal);
  const released = await inv.settle(
    c('release', 1),
    { kind: 'release', id: 'new', checkoutId: 'checkout' },
    signal,
  );
  assert.equal(released.state, 'released');
});
test('100 stock keys fit the default bounded atomic commit', async () => {
  const { inv } = setup();
  const lines = Array.from({ length: 100 }, (_, i) => ({
    kind: 'physical' as const,
    location: 'site',
    sku: String(i),
    lineId: String(i),
    quantity: 1,
  }));
  for (const { location, sku } of lines) await inv.adjust(c('seed'), { location, sku }, 1, signal);
  const reservation = await inv.reserve(c('max'), { id: 'max', checkoutId: 'c', lines }, signal);
  assert.equal(reservation.slices.length, 100);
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
});

test('grouped SKU limits, digital-only orders and payload validation', async () => {
  const { inv, store, clock } = setup();
  const limited = new InventoryService(store, clock, { maxLiveSlices: 1, maxKeys: 1 });
  await inv.adjust(c('stock'), ref, 10, signal);
  const a = hold('a');
  const physical = a.lines[0]!;
  await assert.rejects(
    limited.reserve(c('x'), { ...a, lines: [physical, { ...physical, lineId: 'b' }] }, signal),
    { code: 'capacity' },
  );
  await assert.rejects(
    limited.reserve(
      c('x'),
      {
        ...a,
        lines: [
          physical,
          { kind: 'physical', lineId: 'b', quantity: 1, location: 'east', sku: 'other' },
        ],
      },
      signal,
    ),
    { code: 'capacity' },
  );
  await assert.rejects(inv.reserve(c('x'), { ...a, lines: [physical, physical] }, signal), {
    code: 'invalid',
  });
  await assert.rejects(
    inv.reserve(
      c('x'),
      { ...a, lines: [{ kind: 'digital', lineId: 'a', quantity: 1 }, physical] },
      signal,
    ),
    { code: 'invalid' },
  );
  const digital = await inv.reserve(
    c('digital'),
    { ...a, lines: [{ kind: 'digital', lineId: 'a', quantity: 1 }] },
    signal,
  );
  assert.deepEqual(digital.slices, []);
  assert.equal((await inv.level(ctx, ref, signal))?.version, 1);
  await limited.close();
  await assert.rejects(limited.load(ctx, 'a', signal), { code: 'closed' });
  await inv[Symbol.asyncDispose]();
});

test('dispatch rejects conflicting SKUs on a stored line split across warehouses', async () => {
  const { inv, store } = setup();
  const east = { ...ref, location: 'east' };
  const other = { ...east, sku: 'b' };
  for (const stock of [ref, east, other]) await inv.adjust(c('seed'), stock, 1, signal);
  for (const [name, stocks] of [
    ['split', [ref, east]],
    ['other', [other]],
  ] as const) {
    await inv.reserve(
      c('hold'),
      {
        id: name,
        checkoutId: name,
        lines: stocks.map((stock) => ({ ...stock, kind: 'physical', lineId: 'item', quantity: 1 })),
      },
      signal,
    );
    await inv.settle(
      c('allocate', 1),
      { id: name, kind: 'allocate', checkoutId: name, orderId: name },
      signal,
    );
  }
  const allocation = await inv.load(ctx, 'split', signal);
  assert.ok(allocation);
  const checkpoint = (await store.read(ctx, null, 100, signal)).checkpoint;
  const load = store.load.bind(store);
  store.load = async (...args) => {
    const row = await load(...args);
    if (row && args[1].kind === 'reservation' && args[1].id === 'split') {
      return {
        ...row,
        value: {
          ...allocation,
          slices: allocation.slices.map((slice) =>
            slice.location === 'east' ? { ...slice, sku: other.sku } : slice,
          ),
        },
      };
    }
    return row;
  };
  const ship = () =>
    inv.settle(
      c('ship', 2),
      {
        id: 'split',
        kind: 'dispatch',
        orderId: 'split',
        lines: [{ lineId: 'item', location: 'east', quantity: 1 }],
      },
      signal,
    );
  await assert.rejects(ship(), { code: 'invalid' });
  store.load = load;
  assert.deepEqual((await store.read(ctx, checkpoint, 100, signal)).items, []);
  await ship();
  assert.equal((await inv.level(ctx, east, signal))?.onHand, 0);
  assert.equal((await inv.level(ctx, other, signal))?.allocated, 1);
  assert.equal((await inv.level(ctx, ref, signal))?.allocated, 1);
});

test('expiry rebuilds its stock update when a warehouse receipt wins the commit race', async () => {
  const { inv, store, clock } = setup();
  await inv.adjust(c('seed'), ref, 2, signal);
  await inv.reserve(c('buy'), hold('first'), signal);
  await inv.reserve(c('buy'), hold('second'), signal);
  clock.advance(5);
  const commit = store.commit.bind(store);
  store.commit = async (...args) => {
    if (args[1].operation.namespace === 'reservation_expiry') {
      store.commit = commit;
      const stock = await inv.level(ctx, ref, signal);
      await inv.adjust(c('delivery', stock!.version), ref, 3, signal);
    }
    return commit(...args);
  };
  const page = await inv.expire(ctx, null, 2, signal);
  assert.deepEqual(page.items, ['first', 'second']);
  const stock = await inv.level(ctx, ref, signal);
  assert.equal(stock?.onHand, 5);
  assert.equal(stock?.held, 0);
  assert.deepEqual((await inv.expire(ctx, null, 2, signal)).items, []);
  const events = (await store.read(ctx, null, 100, signal)).items;
  assert.equal(events.filter((event) => event.type === 'reservation.expired').length, 2);
});

test('repeated stock conflicts leave expiry queued for a later sweep', async () => {
  const { inv, store, clock } = setup();
  await inv.adjust(c('seed'), ref, 1, signal);
  await inv.reserve(c('buy'), hold('held'), signal);
  clock.advance(5);
  const commit = store.commit.bind(store);
  let deliveries = 0;
  store.commit = async (...args) => {
    if (args[1].operation.namespace === 'reservation_expiry') {
      const stock = await inv.level(ctx, ref, signal);
      deliveries++;
      await inv.adjust(c(`delivery_${deliveries}`, stock!.version), ref, 1, signal);
    }
    return commit(...args);
  };
  await assert.rejects(inv.expireOne(ctx, 'held', signal), { code: 'conflict' });
  store.commit = commit;
  assert.equal(deliveries, 2);
  assert.equal((await inv.level(ctx, ref, signal))?.held, 1);
  assert.deepEqual((await inv.expire(ctx, null, 1, signal)).items, ['held']);
  assert.equal((await inv.level(ctx, ref, signal))?.onHand, 3);
});

test('adjustment retries reject balances impossible for the requested stock delta', async () => {
  const { inv, store } = setup();
  const max = Number.MAX_SAFE_INTEGER;
  const seed = () => inv.adjust(c('seed'), ref, max - 4, signal);
  const initial = await seed();
  await inv.reserve(c('reserve'), hold('r'), signal);
  const receive = () => inv.adjust(c('delivery', 2), ref, 4, signal);
  const received = await receive();
  assert.equal(received.onHand, max);
  await assert.rejects(inv.adjust(c('overflow', 3), ref, 1, signal), { code: 'invalid' });
  const remove = () => inv.adjust(c('shrinkage', 3), ref, -1, signal);
  const reduced = await remove();
  const checkpoint = (await store.read(ctx, null, 100, signal)).checkpoint;
  const lookup = store.receipt.bind(store);
  for (const [retry, result] of [
    [seed, { ...initial, onHand: max }],
    [seed, { ...initial, allocated: 1 }],
    [receive, { ...received, onHand: 4 }],
    [remove, { ...reduced, onHand: max }],
  ] as const) {
    store.receipt = async (...args) => {
      const receipt = await lookup(...args);
      return receipt && { ...receipt, result };
    };
    await assert.rejects(retry(), { code: 'invalid' });
  }
  store.receipt = lookup;
  assert.deepEqual(await seed(), initial);
  assert.deepEqual(await receive(), received);
  assert.deepEqual(await remove(), reduced);
  assert.deepEqual(await inv.level(ctx, ref, signal), reduced);
  assert.deepEqual((await store.read(ctx, checkpoint, 100, signal)).items, []);
});

test('release rejects a physical allocation that already reports every unit dispatched', async () => {
  const { inv, store } = setup();
  await inv.adjust(c('seed'), ref, 2, signal);
  await inv.reserve(c('hold'), hold('r', 2), signal);
  const allocation = await inv.settle(
    c('allocate', 1),
    { kind: 'allocate', id: 'r', checkoutId: 'checkout', orderId: 'order' },
    signal,
  );
  const release = () =>
    inv.settle(
      c('release', 2),
      { kind: 'release', id: 'r', checkoutId: 'checkout', orderId: 'order' },
      signal,
    );
  const checkpoint = (await store.read(ctx, null, 100, signal)).checkpoint;
  const load = store.load.bind(store);
  const slices = allocation.slices.map((slice) => ({ ...slice, consumed: slice.quantity }));
  store.load = async (...args) => {
    const row = await load(...args);
    return row && args[1].kind === 'reservation'
      ? { ...row, value: { ...allocation, slices } }
      : row;
  };
  await assert.rejects(release(), { code: 'invalid' });
  assert.deepEqual((await store.read(ctx, checkpoint, 100, signal)).items, []);
  assert.equal((await inv.level(ctx, ref, signal))?.allocated, 2);
  for (const invalid of [
    { ...allocation, state: 'released', slices },
    {
      ...allocation,
      state: 'released',
      orderId: null,
      slices: allocation.slices.map((s) => ({ ...s, consumed: 1, released: 1 })),
    },
  ]) {
    store.load = async (...args) => {
      const row = await load(...args);
      return row && { ...row, value: invalid };
    };
    await assert.rejects(inv.load(ctx, 'r', signal), { code: 'invalid' });
  }
  store.load = load;
  assert.equal((await release()).state, 'released');
  assert.equal((await inv.level(ctx, ref, signal))?.allocated, 0);
});

test('stock availability excludes holds until release and allocations until settlement', async () => {
  const { inv, clock } = setup();
  await inv.adjust(c('seed'), ref, 10, signal);
  await inv.reserve(c('reserve'), hold('order_hold', 4), signal);
  await inv.settle(
    c('allocate', 1),
    { kind: 'allocate', id: 'order_hold', checkoutId: 'checkout', orderId: 'order' },
    signal,
  );
  await inv.reserve(c('reserve'), hold('temporary', 3), signal);
  async function available() {
    const stock = await inv.level(ctx, ref, signal);
    assert.ok(stock);
    return availableStock(stock);
  }
  assert.equal(await available(), 3);
  clock.advance(5);
  assert.equal(await available(), 3);
  await inv.expireOne(ctx, 'temporary', signal);
  assert.equal(await available(), 6);
  await inv.settle(
    c('ship', 2),
    {
      kind: 'dispatch',
      id: 'order_hold',
      orderId: 'order',
      lines: [{ lineId: 'a', location: ref.location, quantity: 1 }],
    },
    signal,
  );
  assert.equal(await available(), 6);
  await inv.settle(
    c('release', 3),
    { kind: 'release', id: 'order_hold', orderId: 'order', checkoutId: 'checkout' },
    signal,
  );
  assert.equal(await available(), 9);
});

test('external stock balances require safe whole units within on-hand stock', () => {
  const max = Number.MAX_SAFE_INTEGER;
  assert.equal(availableStock({ onHand: max, held: max - 1, allocated: 1 }), 0);
  for (const [onHand, held, allocated] of [
    [max, max, 1],
    [max + 1, 0, 0],
    [2, 3, 0],
    [2, -1, 0],
    [2, 0, -1],
    [2, 0.5, 0],
  ] as const)
    assert.throws(() => availableStock({ onHand, held, allocated }), { code: 'invalid' });
});

test('remaining reservation quantity validates warehouse counters at safe integer limits', () => {
  const max = Number.MAX_SAFE_INTEGER;
  assert.equal(remainingReservationQuantity({ quantity: max, consumed: max - 2, released: 1 }), 1);
  for (const [quantity, consumed, released] of [
    [0, 0, 0],
    [max + 1, 0, 0],
    [max, max, 1],
    [2, 3, 0],
    [2, -1, 0],
    [2, 0, -1],
    [2, 0, 0.5],
  ] as const)
    assert.throws(() => remainingReservationQuantity({ quantity, consumed, released }), {
      code: 'invalid',
    });
});

test('prepared allocation matches the inspected reservation independent of slice order', async () => {
  const { inv } = setup();
  await inv.adjust(c('seed'), ref, 2, signal);
  const lines = ['first', 'second'].map((lineId) => ({
    ...ref,
    kind: 'physical' as const,
    lineId,
    quantity: 1,
  }));
  const reservation = await inv.reserve(
    c('hold'),
    { id: 'r', checkoutId: 'checkout', lines },
    signal,
  );
  const action = { kind: 'allocate' as const, id: 'r', checkoutId: 'checkout', orderId: 'order' };
  const prepare = (expected: typeof reservation) =>
    inv.prepareSettlement(c('allocate', 1), action, signal, expected);
  for (const expected of [
    { ...reservation, expiresAt: reservation.expiresAt + 1 },
    {
      ...reservation,
      slices: reservation.slices.map((slice) => ({ ...slice, location: 'other' })),
    },
    { ...reservation, checkoutId: 'other' },
  ])
    await assert.rejects(prepare(expected), { code: 'invalid' });
  const slices = [...reservation.slices].reverse();
  const preparing = prepare({ ...reservation, slices });
  slices.pop();
  assert.equal((await preparing).result.state, 'allocated');
  assert.deepEqual(await inv.load(ctx, 'r', signal), reservation);
});

test('purchase stock reconciles physical quantities across locations without reserving digital lines', () => {
  const physical = { kind: 'physical', id: 'line', sku: 'book', quantity: 2 };
  const digital = { kind: 'digital', id: 'grant', quantity: 1 };
  const quote = { tenant: 'buyer', lines: [physical, digital] };
  const east = { lineId: 'line', sku: 'book', location: 'east', quantity: 1 };
  const west = { ...east, location: 'west' };
  const reservation = { tenant: 'buyer', slices: [west, east] };
  verifyPurchaseStock(quote, reservation, 2, 2);
  verifyPurchaseStock({ ...quote, lines: [digital] }, { ...reservation, slices: [] });
  for (const slices of [
    [east],
    [east, east],
    [east, { ...west, sku: 'other' }],
    [east, { ...west, quantity: 2 }],
    [east, { ...west, lineId: 'grant' }],
    [
      { ...east, quantity: -1 },
      { ...west, quantity: 3 },
    ],
  ]) {
    assert.throws(() => verifyPurchaseStock(quote, { ...reservation, slices }), {
      code: 'invalid',
    });
  }
  assert.throws(() => verifyPurchaseStock(quote, { ...reservation, tenant: 'other' }), {
    code: 'invalid',
  });
  assert.throws(() => verifyPurchaseStock({ ...quote, lines: [physical, physical] }, reservation), {
    code: 'invalid',
  });
  assert.throws(() => verifyPurchaseStock(quote, reservation, 1, 2), { code: 'capacity' });
  assert.throws(() => verifyPurchaseStock(quote, reservation, 2, 1), { code: 'capacity' });
});
