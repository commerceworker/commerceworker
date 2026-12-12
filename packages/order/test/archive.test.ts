import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encodeCanonicalJson } from '@commerceworker/events';
import {
  type ArchivedQuote,
  archiveQuote,
  OrderHistory,
  OrderService,
  readArchivedQuote,
} from '@commerceworker/order';
import { buildQuote, ctx, harness, s, standardQuote } from './fixture.ts';

type Mutable = Record<string, unknown>;
const clone = (q: ArchivedQuote): Mutable => structuredClone(q) as unknown as Mutable;

test('the archive codec round-trips an archived quote', async () => {
  const archived = archiveQuote(await standardQuote());
  assert.deepEqual(readArchivedQuote(structuredClone(archived)), archived);
  const digital = archiveQuote(
    await buildQuote({ lines: [{ id: 'D', kind: 'digital', quantity: 1, unit: 10n }] }),
  );
  assert.deepEqual(readArchivedQuote(structuredClone(digital)), digital);
});

test('the archive codec rejects tampered and malformed rows', async () => {
  const archived = archiveQuote(await standardQuote());
  const cases: [string, (q: Mutable) => unknown][] = [
    ['not an object', () => 'quote'],
    ['null', () => null],
    ['an array', () => [archived]],
    ['an unknown field', (q) => ({ ...q, note: 'x' })],
    ['a missing field', ({ zone: _zone, ...rest }) => rest],
    ['another schema version', (q) => ({ ...q, schemaVersion: 2 })],
    ['an unknown currency', (q) => ({ ...q, currency: 'XXQ' })],
    ['another exponent', (q) => ({ ...q, minorDigits: 3 })],
    ['a numeric amount', (q) => ({ ...q, totals: { ...(q.totals as Mutable), payable: 1375 } })],
    ['a leading zero', (q) => ({ ...q, totals: { ...(q.totals as Mutable), payable: '01375' } })],
    ['a negative amount', (q) => ({ ...q, freight: { ...(q.freight as Mutable), charge: '-50' } })],
    ['a changed total', (q) => ({ ...q, totals: { ...(q.totals as Mutable), payable: '1' } })],
    [
      'a changed line net',
      (q) => ({
        ...q,
        lines: (q.lines as Mutable[]).map((l, i) => (i ? l : { ...l, net: '901' })),
      }),
    ],
    [
      'an extra line field',
      (q) => ({
        ...q,
        lines: (q.lines as Mutable[]).map((l) => ({ ...l, price: '1' })),
      }),
    ],
    ['a dropped discount', (q) => ({ ...q, discounts: [] })],
    ['a dropped tax', (q) => ({ ...q, taxes: (q.taxes as Mutable[]).slice(1) })],
    ['a service without freight', (q) => ({ ...q, service: null })],
    [
      'an extra service field',
      (q) => ({ ...q, service: { ...(q.service as Mutable), charge: '50' } }),
    ],
    ['a malformed digest', (q) => ({ ...q, digest: 'x' })],
    ['a non-array line list', (q) => ({ ...q, lines: {} })],
    ['a null line', (q) => ({ ...q, lines: [null] })],
  ];
  for (const [name, change] of cases)
    assert.throws(
      () => readArchivedQuote(change(clone(archived))),
      (error: { code?: string }) =>
        ['invalid', 'currency', 'capacity'].includes(error.code ?? '') || assert.fail(name),
      name,
    );
});

test('the archive codec enforces its line and allocation limits', async () => {
  const quote = await buildQuote({
    lines: [
      { id: 'A', quantity: 1, unit: 100n },
      { id: 'B', quantity: 1, unit: 100n },
    ],
    padding: 3,
  });
  const archived = archiveQuote(quote, 2, 3);
  assert.throws(() => archiveQuote(quote, 1, 3), { code: 'capacity' });
  assert.throws(() => archiveQuote(quote, 2, 2), { code: 'capacity' });
  assert.deepEqual(readArchivedQuote(clone(archived), { lines: 2, allocations: 3 }), archived);
  assert.throws(() => readArchivedQuote(clone(archived), { lines: 1 }), { code: 'capacity' });
  assert.throws(() => readArchivedQuote(clone(archived), { allocations: 2 }), {
    code: 'capacity',
  });
});

test('history rejects a stored archive that no longer matches the order digest', async () => {
  const h = await harness(await standardQuote());
  await h.authorize();
  await h.place();
  const key = { kind: 'order_quote', id: 'order' };
  const load = h.store.load.bind(h.store);
  for (const change of [
    (q: Mutable) => ({ ...q, cartVersion: 2 }),
    (q: Mutable) => ({ ...q, tenant: 'other' }),
    (q: Mutable) => ({ ...q, extra: true }),
  ]) {
    h.store.load = async (scope, target, signal) => {
      const row = await load(scope, target, signal);
      return row && target.kind === key.kind
        ? { ...row, value: change(row.value as Mutable) as never }
        : row;
    };
    await assert.rejects(h.orders.history(ctx, 'order', s), { code: 'invalid' });
  }
  h.store.load = load;
  assert.equal((await h.orders.history(ctx, 'order', s))?.totals.payable, '1375');
});

test('history stays readable after the snapshot and allocation limits are lowered', async () => {
  const quote = await buildQuote({
    lines: [{ id: 'A', quantity: 1, unit: 100n }],
    freight: 10n,
    bps: 1000,
    padding: 40,
  });
  const h = await harness(quote, { lines: 2, allocations: 50 });
  await h.authorize();
  await h.place();
  const size = encodeCanonicalJson(archiveQuote(quote, 2, 50), {
    bytes: 1 << 20,
    items: 1 << 20,
  }).length;
  await using lowered = new OrderService({
    ...h.deps,
    lines: 1,
    allocations: 2,
    snapshotBytes: 2048,
  });
  assert.ok(size > 2048);
  assert.equal((await lowered.history(ctx, 'order', s))?.taxes.length, 42);
  await using history = new OrderHistory({ store: h.store, clock: h.clock });
  assert.equal((await history.history(ctx, 'order', s))?.discounts.length, 40);
  assert.equal((await history.load(ctx, 'order', s))?.state, 'placed');
  assert.equal(await history.history(ctx, 'missing', s), null);
});
