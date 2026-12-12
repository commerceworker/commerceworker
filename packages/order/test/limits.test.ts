import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encodeCanonicalJson } from '@commerceworker/events';
import {
  archiveQuote,
  defaultOrderLimits,
  OrderCancellationWorker,
  OrderHistory,
  OrderService,
  orderReadCeilings,
} from '@commerceworker/order';
import { aborted, buildQuote, ctx, harness, s, standardQuote } from './fixture.ts';

test('constructors reject invalid dependencies with TypeError and limits with RangeError', async () => {
  const h = await harness(await standardQuote());
  const { deps } = h;
  for (const bad of [
    { ...deps, store: {} },
    { ...deps, inventory: null },
    { ...deps, payments: { load: () => null } },
    { ...deps, clock: {} },
    { ...deps, unknown: 1 },
  ])
    assert.throws(() => new OrderService(bad as never), TypeError);
  for (const limits of [
    { lines: 0 },
    { lines: orderReadCeilings.lines + 1 },
    { fulfillments: 0 },
    { fulfillments: orderReadCeilings.fulfillments + 1 },
    { allocations: orderReadCeilings.allocations + 1 },
    { slices: 0 },
    { slices: orderReadCeilings.slices + 1 },
    { snapshotBytes: orderReadCeilings.snapshotBytes + 1 },
    { lines: 1.5 },
    { lines: '10' },
  ])
    assert.throws(() => new OrderService({ ...deps, ...(limits as object) }), RangeError);
  assert.throws(() => new OrderHistory({ store: deps.store } as never), TypeError);
  assert.throws(() => new OrderHistory({ ...deps } as never), TypeError);
  assert.throws(() => new OrderCancellationWorker({ ...deps, clock: null } as never), TypeError);
  assert.throws(() => new OrderCancellationWorker({ ...deps, extra: 1 } as never), TypeError);
  for (const option of [
    { maxFailures: 0 },
    { maxFailures: 101 },
    { page: 1001 },
    { retryBaseMs: 0 },
    { retryBaseMs: 1000, retryMaxMs: 999 },
  ])
    assert.throws(() => new OrderCancellationWorker({ ...deps, ...option }), RangeError);
});

test('the snapshot limit must hold a quote at the configured line and allocation limits', async () => {
  const { deps } = await harness(await standardQuote());
  const bytes = defaultOrderLimits.snapshotBytes;
  // 1,024 + 100 lines * 256 + allocations * 352 must fit in 131,072 bytes.
  await using fits = new OrderService({ ...deps, allocations: 296 });
  assert.ok(fits);
  assert.throws(() => new OrderService({ ...deps, allocations: 297 }), RangeError);
  assert.throws(() => new OrderService({ ...deps, snapshotBytes: bytes - 14337 }), RangeError);
  await using smaller = new OrderService({ ...deps, snapshotBytes: bytes - 14336 });
  assert.ok(smaller);
});

const digital = (count: number, padding = 0, label = '') =>
  buildQuote({
    lines: Array.from({ length: count }, (_, i) => ({
      id: `L${i}`,
      kind: 'digital' as const,
      quantity: 1,
      unit: 100n,
      label: `${label}${i}`,
    })),
    padding,
  });

test('placement accepts exactly the line limit', async () => {
  const quote = await digital(3);
  const at = await harness(quote, { lines: 3 });
  await at.authorize();
  assert.equal((await at.place()).lines.length, 3);
  const over = await harness(quote, { lines: 2 });
  await over.authorize();
  await assert.rejects(over.place(), { code: 'capacity' });
});

test('placement accepts exactly the allocation limit', async () => {
  const quote = await digital(1, 4);
  const at = await harness(quote, { allocations: 4 });
  await at.authorize();
  assert.equal((await at.place()).state, 'placed');
  const over = await harness(quote, { allocations: 3 });
  await over.authorize();
  await assert.rejects(over.place(), { code: 'capacity' });
});

test('placement accepts an archive of exactly the snapshot limit', async () => {
  const quote = await digital(8, 0, 'x'.repeat(120));
  const size = new TextEncoder().encode(
    encodeCanonicalJson(archiveQuote(quote), { bytes: 1 << 20, items: 1 << 20 }),
  ).length;
  const limits = { lines: 8, allocations: 1 };
  const at = await harness(quote, { ...limits, snapshotBytes: size });
  await at.authorize();
  assert.equal((await at.place()).state, 'placed');
  const under = await harness(quote, { ...limits, snapshotBytes: size - 1 });
  await under.authorize();
  await assert.rejects(under.place(), { code: 'capacity' });
});

test('the fulfillment limit applies to new shipments', async () => {
  const h = await harness(await standardQuote(), { fulfillments: 1 });
  await h.authorize();
  await h.place();
  const allocate = (id: string, version: number) =>
    h.orders.apply(
      h.c(id, version),
      'order',
      {
        kind: 'allocate',
        fulfillmentId: id,
        lines: [{ lineId: 'A', location: 'west', quantity: 1 }],
      },
      s,
    );
  const first = await allocate('first', 1);
  await assert.rejects(allocate('second', first.version), { code: 'capacity' });
});

test('every async method refuses an aborted signal', async () => {
  const h = await harness(await standardQuote());
  await h.authorize();
  await h.place();
  const worker = new OrderCancellationWorker(h.deps);
  const history = new OrderHistory({ store: h.store, clock: h.clock });
  const order = await h.orders.load(ctx, 'order', s);
  const calls: [string, () => Promise<unknown>][] = [
    ['load', () => h.orders.load(ctx, 'order', aborted)],
    ['history', () => h.orders.history(ctx, 'order', aborted)],
    ['place', () => h.orders.place(h.c('place', 0), 'order', h.placement, aborted)],
    [
      'preparePlacement',
      () => h.orders.preparePlacement(h.c('again', 0), 'other', h.placement, aborted),
    ],
    ['apply', () => h.orders.apply(h.c('cancel', 1), 'order', { kind: 'cancel' }, aborted)],
    ['resumeCancellation', () => h.orders.resumeCancellation(ctx, 'order', aborted)],
    ['OrderHistory.load', () => history.load(ctx, 'order', aborted)],
    ['OrderHistory.history', () => history.history(ctx, 'order', aborted)],
    ['OrderHistory.archivedQuote', () => history.archivedQuote(ctx, order!, aborted)],
    ['worker.resume', () => worker.resume(ctx, 'order', aborted)],
    ['worker.run', () => worker.run(ctx, null, 10, aborted)],
    ['worker.attempt', () => worker.attempt(ctx, 'order', aborted)],
  ];
  for (const [name, call] of calls) await assert.rejects(call(), { code: 'aborted' }, name);
  assert.equal((await h.orders.load(ctx, 'order', s))?.version, 1);
  await worker.close();
  await history.close();
});
