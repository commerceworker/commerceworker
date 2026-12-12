import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { InventoryService } from '@commerceworker/inventory';
import { OrderCancellationWorker } from '@commerceworker/order';
import { type PaymentProvider, ReconciliationRequiredError } from '@commerceworker/payment';
import type { MemoryPaymentProcessor } from '@commerceworker/payment/testing';
import { ctx, harness, s, standardQuote } from './fixture.ts';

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
async function cancelling(captured: boolean) {
  const h = await harness(await standardQuote(), {}, captured ? pendingRefunds : undefined);
  await h.authorize();
  await h.place();
  if (captured) await h.capture();
  await h.orders.apply(h.c('cancel', 1), 'order', { kind: 'cancel' }, s);
  return h;
}
const due = async (h: Awaited<ReturnType<typeof cancelling>>) =>
  (await h.store.due(ctx, { queue: 'order_cancellation' }, s)).items.map((k) => k.id);

test('the worker completes a cancellation whose authorization can be voided', async () => {
  const h = await cancelling(false);
  await using worker = new OrderCancellationWorker(h.deps);
  const page = await worker.run(ctx, null, 10, s);
  assert.deepEqual(page, {
    cancelled: ['order'],
    deferred: [],
    parked: [],
    failures: [],
    next: null,
  });
  assert.equal((await h.orders.load(ctx, 'order', s))?.state, 'cancelled');
  assert.deepEqual(await due(h), []);
});

test('a slow refund keeps polling with a capped delay and never parks', async () => {
  const h = await cancelling(true);
  await using worker = new OrderCancellationWorker({
    ...h.deps,
    maxFailures: 3,
    retryBaseMs: 1000,
    retryMaxMs: 1500,
  });
  let page = await worker.run(ctx, null, 10, s);
  assert.deepEqual(page.deferred, ['order']);
  assert.deepEqual(page.failures, []);
  assert.deepEqual(await due(h), []);
  assert.deepEqual(await worker.attempt(ctx, 'order', s), {
    orderId: 'order',
    orderVersion: 2,
    failures: 0,
    state: 'waiting',
    reason: 'pending',
  });
  h.clock.advance(999);
  assert.deepEqual(await due(h), []);
  h.clock.advance(1);
  assert.deepEqual(await due(h), ['order']);
  // Well past maxFailures polls: the delay caps at retryMaxMs and the order is never parked.
  for (let poll = 0; poll < 10; poll++) {
    page = await worker.run(ctx, null, 10, s);
    assert.deepEqual(page.deferred, ['order']);
    assert.deepEqual(page.parked, []);
    h.clock.advance(1499);
    assert.deepEqual(await due(h), []);
    h.clock.advance(1);
    assert.deepEqual(await due(h), ['order']);
  }
  assert.equal((await worker.attempt(ctx, 'order', s))?.state, 'waiting');
  assert.equal((await h.orders.load(ctx, 'order', s))?.state, 'cancelling');
  const events = (await h.store.read(ctx, null, 200, s)).items.map((e) => e.type);
  assert.equal(events.filter((t) => t === 'order.cancellation_deferred').length, 11);
  assert.equal(events.filter((t) => t === 'order.cancellation_parked').length, 0);
});

test('the worker reports failures per item and keeps paging', async () => {
  const h = await cancelling(false);
  const inventory = {
    load: async () => {
      throw new Error('Inventory unavailable');
    },
  } as unknown as InventoryService;
  await using worker = new OrderCancellationWorker({ ...h.deps, inventory });
  const listDue = h.store.due.bind(h.store);
  h.store.due = async (scope, query, signal) => {
    const page = await listDue(scope, query, signal);
    return { ...page, items: [{ kind: 'cart', id: 'stray' }, ...page.items] };
  };
  const page = await worker.run(ctx, null, 10, s);
  assert.deepEqual(page.failures, [
    { id: 'stray', code: 'invalid' },
    { id: 'order', code: 'internal' },
  ]);
  assert.deepEqual(page.deferred, ['order']);
  assert.equal((await worker.attempt(ctx, 'order', s))?.reason, 'internal');
  await assert.rejects(worker.run(ctx, null, 101, s), { code: 'invalid' });
  await assert.rejects(worker.run(ctx, null, 0, s), { code: 'invalid' });
});

test('a reversal that needs merchant reconciliation parks the cancellation at once', async () => {
  const h = await cancelling(true);
  const payments = new Proxy(h.deps.payments, {
    get(target, name, receiver) {
      if (name === 'reverse')
        return async () => {
          throw new ReconciliationRequiredError();
        };
      const value = Reflect.get(target, name, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  await using worker = new OrderCancellationWorker({ ...h.deps, payments, maxFailures: 8 });
  const page = await worker.run(ctx, null, 10, s);
  assert.deepEqual(page.failures, [{ id: 'order', code: 'reconciliation' }]);
  assert.deepEqual(page.parked, ['order']);
  assert.deepEqual(await due(h), []);
  const attempt = await worker.attempt(ctx, 'order', s);
  assert.equal(attempt?.state, 'parked');
  assert.equal(attempt?.reason, 'reconciliation');
});

test('a refund the processor keeps declining counts toward parking', async () => {
  let refunds = 0;
  const declining = (processor: MemoryPaymentProcessor): PaymentProvider => ({
    retentionMs: processor.retentionMs,
    lookup: (l, signal) => processor.lookup(l, signal),
    submit: async (input, signal) => {
      if (input.kind !== 'refund') return processor.submit(input, signal);
      refunds++;
      const { vaultId: _vault, submitBefore: _deadline, ...lookup } = input;
      return { ...lookup, status: 'declined' };
    },
  });
  const h = await harness(await standardQuote(), {}, declining);
  await h.authorize();
  await h.place();
  await h.capture();
  await h.orders.apply(h.c('cancel', 1), 'order', { kind: 'cancel' }, s);
  await using worker = new OrderCancellationWorker({
    ...h.deps,
    maxFailures: 3,
    retryBaseMs: 1000,
    retryMaxMs: 1000,
  });
  const parked: string[] = [];
  for (let run = 0; run < 6 && !parked.length; run++) {
    parked.push(...(await worker.run(ctx, null, 10, s)).parked);
    h.clock.advance(1000);
  }
  assert.deepEqual(parked, ['order']);
  assert.equal(refunds, 3);
  const attempt = await worker.attempt(ctx, 'order', s);
  assert.equal(attempt?.state, 'parked');
  assert.equal(attempt?.reason, 'unreversed');
  assert.deepEqual(await due(h), []);
});
