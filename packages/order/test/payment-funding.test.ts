import assert from 'node:assert/strict';
import { test } from 'node:test';
import { money } from '@commerceworker/money';
import { archiveQuote, paymentComponents } from '@commerceworker/order';
import type { AttemptLookup, PaymentProvider } from '@commerceworker/payment';
import type { MemoryPaymentProcessor } from '@commerceworker/payment/testing';
import { ctx, type Harness, harness, s, standardQuote } from './fixture.ts';

function pendingRefunds(processor: MemoryPaymentProcessor): PaymentProvider {
  return {
    retentionMs: processor.retentionMs,
    lookup: (l, signal) => processor.lookup(l, signal),
    submit: async (input, signal) => {
      if (input.kind !== 'refund') return processor.submit(input, signal);
      const { vaultId: _vault, submitBefore: _deadline, ...lookup } = input;
      return { ...lookup, status: 'pending' };
    },
  };
}
async function placed(provider?: (p: MemoryPaymentProcessor) => PaymentProvider) {
  const h = await harness(await standardQuote(), {}, provider);
  await h.authorize();
  await h.place();
  await h.capture();
  return h;
}
function allocate(h: Harness, version: number, id: string, lineId: string, quantity = 1) {
  return h.orders.apply(
    h.c(`allocate_${id}`, version),
    'order',
    { kind: 'allocate', fulfillmentId: id, lines: [{ lineId, location: 'west', quantity }] },
    s,
  );
}
const dispatch = (h: Harness, version: number, id: string) =>
  h.orders.apply(
    h.c(`dispatch_${id}`, version),
    'order',
    { kind: 'dispatch', fulfillmentId: id },
    s,
  );
type Components = Harness['components'];

test('payment components follow the archived quote', async () => {
  const quote = archiveQuote(await standardQuote());
  assert.deepEqual(paymentComponents(quote), [
    { id: 'line_0', units: 2, minor: '900' },
    { id: 'line_1', units: 1, minor: '300' },
    { id: 'freight', units: 1, minor: '50' },
    { id: 'tax_0', units: 2, minor: '90' },
    { id: 'tax_1', units: 1, minor: '30' },
    { id: 'tax_2', units: 1, minor: '5' },
  ]);
});

const shift = (list: Components, from: string, to: string, by: bigint): Components =>
  list.map((c) =>
    c.id === from
      ? { ...c, amount: money(c.amount.minor - by, c.amount.currency) }
      : c.id === to
        ? { ...c, amount: money(c.amount.minor + by, c.amount.currency) }
        : c,
  );
const variants: readonly (readonly [string, (list: Components) => Components])[] = [
  [
    'a lump-sum component',
    (list) => [
      {
        id: 'invoice',
        units: 1,
        amount: money(
          list.reduce((n, c) => n + c.amount.minor, 0n),
          list[0]!.amount.currency,
        ),
      },
    ],
  ],
  [
    'a component with other units',
    (list) => list.map((c) => (c.id === 'line_0' ? { ...c, units: 1 } : c)),
  ],
  ['components that move money between lines', (list) => shift(list, 'line_1', 'line_0', 1n)],
  [
    'freight folded into a line',
    (list) => shift(list, 'freight', 'line_1', 50n).filter((c) => c.id !== 'freight'),
  ],
  [
    'a renamed component',
    (list) => list.map((c) => (c.id === 'tax_2' ? { ...c, id: 'tax_9' } : c)),
  ],
];
for (const [name, change] of variants) {
  test(`placement rejects a payment with ${name}`, async () => {
    const h = await harness(await standardQuote());
    await h.authorize(change(h.components));
    await assert.rejects(h.place(), { code: 'invalid' });
    assert.equal(await h.orders.load(ctx, 'order', s), null);
  });
}

test('dispatch after a full refund is rejected', async () => {
  const h = await placed();
  const a = await allocate(h, 1, 'box', 'A', 2);
  await h.refund(
    'everything',
    h.components.map((c) => ({ component: c.id, units: c.units })),
  );
  await assert.rejects(dispatch(h, a.version, 'box'), { code: 'invalid' });
  assert.equal((await h.orders.load(ctx, 'order', s))?.lines[0]?.dispatched, 0);
});

test('a pending refund blocks dispatch of any line', async () => {
  const h = await placed(pendingRefunds);
  let o = await allocate(h, 1, 'a', 'A', 2);
  o = await allocate(h, o.version, 'b', 'B');
  o = await dispatch(h, o.version, 'a');
  await h.refund('pending', [{ component: 'freight', units: 1 }]);
  assert.equal((await h.payments.load(ctx, 'order', s))?.components[2]?.reserved, 1);
  await assert.rejects(dispatch(h, o.version, 'b'), { code: 'invalid' });
});

test('close is rejected while a refund is pending and allowed after a settled one', async () => {
  for (const pending of [true, false]) {
    const h = await placed(pending ? pendingRefunds : undefined);
    let o = await allocate(h, 1, 'all', 'A', 2);
    o = await allocate(h, o.version, 'rest', 'B');
    for (const id of ['all', 'rest']) {
      o = await dispatch(h, o.version, id);
      o = await h.orders.apply(
        h.c(`deliver_${id}`, o.version),
        'order',
        { kind: 'deliver', fulfillmentId: id },
        s,
      );
    }
    await h.refund('goodwill', [{ component: 'freight', units: 1 }]);
    const close = h.orders.apply(h.c('close', o.version), 'order', { kind: 'close' }, s);
    if (pending) await assert.rejects(close, { code: 'invalid' });
    else assert.equal((await close).state, 'closed');
  }
});

test('a refunded line cannot ship but other lines can', async () => {
  const h = await placed();
  let o = await allocate(h, 1, 'a', 'A', 2);
  o = await allocate(h, o.version, 'b', 'B');
  await h.refund('line_a', [{ component: 'line_0', units: 2 }]);
  o = await dispatch(h, o.version, 'b');
  assert.equal(o.lines[1]?.dispatched, 1);
  await assert.rejects(dispatch(h, o.version, 'a'), { code: 'invalid' });
});

test('dispatch may not exceed the units still funded on a line or its taxes', async () => {
  for (const component of ['line_0', 'tax_0']) {
    const h = await placed();
    let o = await allocate(h, 1, 'first', 'A');
    o = await allocate(h, o.version, 'second', 'A');
    await h.refund('one_unit', [{ component, units: 1 }]);
    o = await dispatch(h, o.version, 'first');
    assert.equal(o.lines[0]?.dispatched, 1);
    await assert.rejects(dispatch(h, o.version, 'second'), { code: 'invalid' });
  }
});

test('a settled freight refund does not block dispatch', async () => {
  const h = await placed();
  const o = await allocate(h, 1, 'a', 'A', 2);
  await h.refund('shipping', [{ component: 'freight', units: 1 }]);
  assert.equal((await dispatch(h, o.version, 'a')).lines[0]?.dispatched, 2);
});

test('direct placement requires a currently confirmed authorization', async () => {
  for (const status of ['unknown', 'expired'] as const) {
    const h = await harness(await standardQuote());
    const approval = await h.authorize();
    const row = await h.store.load(ctx, { kind: 'payment_attempt', id: approval.attemptId }, s);
    const lookup = row!.value.lookup as unknown as AttemptLookup;
    if (status === 'expired') await h.processor.expire(lookup, s);
    else h.processor.answerLookups(lookup, status);
    await assert.rejects(h.place(), { code: status === 'expired' ? 'invalid' : 'transient' });
    assert.equal(await h.orders.load(ctx, 'order', s), null);
    assert.equal((await h.inventory.load(ctx, 'hold', s))?.state, 'held');
  }
});
