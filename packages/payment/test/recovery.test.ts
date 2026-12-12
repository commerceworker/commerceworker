import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CommerceStore, EntityKey, JsonObject } from '@commerceworker/events';
import { MemoryCommerceStore } from '@commerceworker/events/testing';
import { currency, money } from '@commerceworker/money';
import {
  type AttemptLookup,
  type PaymentAction,
  type PaymentProvider,
  PaymentService,
  type ProcessorOutcome,
  ReconciliationRequiredError,
  verifyPreparedAuthorization,
} from '@commerceworker/payment';
import { MemoryPaymentProcessor, testPaymentProvider } from '@commerceworker/payment/testing';
import { type Context, id } from '@commerceworker/util';
import { ManualClock } from '@commerceworker/util/testing';

const ctx: Context = { tenant: id('shop'), correlation: id('test') },
  s = new AbortController().signal;
const c = (key: string, expected: number) => ({ ctx, expected, key: id<'command'>(key) });
const usd = currency('USD');
const auth = {
  kind: 'authorize',
  paymentId: 'order',
  account: 'merchant',
  amount: money(10n, usd),
  method: { tenant: 'shop', account: 'merchant', vaultId: 'vm_fixture' },
  components: [{ id: 'line', units: 3, amount: money(10n, usd) }],
} as const satisfies PaymentAction;
const attemptKey = (attemptId: string): EntityKey => ({ kind: 'payment_attempt', id: attemptId });

function fixture(options: { retentionMs?: number; forget?: boolean } = {}) {
  const clock = new ManualClock(10);
  const store = new MemoryCommerceStore(clock, { replayMs: 5 });
  const processor = new MemoryPaymentProcessor(clock, {
    ...(options.retentionMs === undefined ? {} : { retentionMs: options.retentionMs }),
    ...(options.forget ? { forgetAfterRetention: true } : {}),
  });
  return { clock, store, processor };
}
async function events(store: MemoryCommerceStore, type?: string): Promise<string[]> {
  const all = (await store.read(ctx, null, 200, s)).items.map((e) => e.type);
  return type === undefined ? all : all.filter((t) => t === type);
}
async function queued(store: MemoryCommerceStore, queue: string): Promise<string[]> {
  return (await store.due(ctx, { queue }, s)).items.map((k) => k.id);
}

const inconclusive: Record<
  string,
  (input: AttemptLookup, real: ProcessorOutcome) => ProcessorOutcome | Promise<never>
> = {
  pending: (input) => ({ ...input, status: 'pending' }),
  unknown: (input) => ({ ...input, status: 'unknown' }),
  throws: () => Promise.reject(Error('processor offline')),
  missing: (input) => ({ ...input, status: 'missing' }),
  declined: (input) => ({ ...input, status: 'declined' }),
  mismatchedId: (input) => ({
    ...input,
    kind: 'authorize',
    status: 'expired',
    externalId: 'other',
  }),
  mismatchedAccount: (input) => ({
    ...input,
    account: 'elsewhere',
    kind: 'authorize',
    status: 'expired',
    externalId: 'other',
  }),
};
for (const [name, answer] of Object.entries(inconclusive)) {
  test(`checkout-style resume returns the approval while the expiry lookup is ${name}`, async () => {
    const { clock, store, processor } = fixture();
    await using service = new PaymentService(store, processor, clock);
    const approval = await service.execute(c('authorize', 0), auth, s);
    let lookups = 0;
    await using worker = new PaymentService(
      store,
      {
        retentionMs: processor.retentionMs,
        submit: (input, signal) => processor.submit(input, signal),
        lookup: async (input, signal) => {
          lookups++;
          return answer(input, await processor.lookup(input, signal));
        },
      },
      clock,
    );
    const before = await events(store);
    assert.deepEqual(await worker.reconcile(ctx, approval.attemptId, s), approval);
    assert.equal(lookups, 1);
    assert.equal((await worker.load(ctx, 'order', s))?.state, 'authorized');
    assert.deepEqual(await events(store), before);
    const observed = await worker.observeExpiry(ctx, approval.attemptId, s);
    const expected =
      name === 'missing' || name === 'declined'
        ? { status: 'contradicted', reason: name }
        : {
            status: 'inconclusive',
            reason:
              name === 'throws' ? 'unknown' : name.startsWith('mismatched') ? 'mismatch' : name,
          };
    assert.deepEqual(
      { status: observed.status, reason: 'reason' in observed ? observed.reason : null },
      expected,
    );
    assert.deepEqual(await events(store), before);
  });
}

test('a confirmed expiry of the original approval transitions once and keeps the receipt', async () => {
  const { clock, store, processor } = fixture();
  await using service = new PaymentService(store, processor, clock);
  const approval = await service.execute(c('authorize', 0), auth, s);
  const row = await store.load(ctx, attemptKey(approval.attemptId), s);
  assert.ok(row);
  await processor.expire(row.value.lookup as AttemptLookup, s);
  assert.deepEqual(await service.reconcile(ctx, approval.attemptId, s), approval);
  assert.equal((await service.load(ctx, 'order', s))?.state, 'expired');
  assert.equal((await service.observeExpiry(ctx, approval.attemptId, s)).status, 'expired');
  assert.equal((await events(store, 'payment.authorization_expired')).length, 1);
  await assert.rejects(
    service.execute(c('capture', 3), { kind: 'capture', paymentId: 'order' }, s),
    { code: 'invalid' },
  );
});

test('observeExpiry reports an active approval and refuses other attempts', async () => {
  const { clock, store, processor } = fixture();
  await using service = new PaymentService(store, processor, clock);
  const approval = await service.execute(c('authorize', 0), auth, s);
  assert.equal((await service.observeExpiry(ctx, approval.attemptId, s)).status, 'active');
  await assert.rejects(service.observeExpiry(ctx, approval.attemptId, s, 'other'), {
    code: 'invalid',
  });
  const capture = await service.execute(
    c('capture', 2),
    { kind: 'capture', paymentId: 'order' },
    s,
  );
  assert.equal((await service.observeExpiry(ctx, approval.attemptId, s)).status, 'closed');
  await assert.rejects(service.observeExpiry(ctx, capture.attemptId, s), { code: 'invalid' });
  await assert.rejects(service.observeExpiry(ctx, 'unknown_attempt', s), { code: 'invalid' });
});

async function prepared(service: PaymentService, clock: ManualClock, deadlineIn = 5) {
  const deadline = clock.now() + deadlineIn;
  const p = await service.prepareAuthorization(c('accept', 0), auth, deadline, s);
  return { deadline, prepared: p };
}
test('verifyPreparedAuthorization rejects anything beyond the exact prepared change', async () => {
  const { clock, store, processor } = fixture({ retentionMs: 1000 });
  await using service = new PaymentService(store, processor, clock);
  const { deadline, prepared: p } = await prepared(service, clock);
  const verify = (change: JsonObject, retention: number | null = 1000) =>
    verifyPreparedAuthorization(
      c('accept', 0),
      auth,
      { ...p, change: change as unknown as typeof p.change },
      deadline,
      s,
      1,
      retention ?? undefined,
    );
  await verify(p.change as unknown as JsonObject);
  const other = { kind: 'other', id: 'x' };
  const attempt = p.change.writes.find((w) => w.key.kind === 'payment_attempt');
  assert.ok(attempt);
  const tampered: Record<string, JsonObject> = {
    extraWrite: {
      ...p.change,
      writes: [...p.change.writes, { key: other, schemaVersion: 1, value: {} }],
    },
    extraGuard: { ...p.change, guards: [...p.change.guards, { key: other, expected: 3 }] },
    extraDue: {
      ...p.change,
      due: [...p.change.due, { queue: 'elsewhere', key: attempt.key, dueAt: 0 }],
    },
    extraFact: {
      ...p.change,
      facts: [...p.change.facts, { key: other, type: 'other.fact', schemaVersion: 1, payload: {} }],
    },
    changedPayload: { ...p.change, facts: p.change.facts.map((f) => ({ ...f, payload: {} })) },
    renamedFact: {
      ...p.change,
      facts: p.change.facts.map((f) =>
        f.key.kind === 'payment' ? { ...f, type: 'other.fact' } : f,
      ),
    },
    extraField: { ...p.change, validFrom: 1 },
  } as unknown as Record<string, JsonObject>;
  for (const [name, change] of Object.entries(tampered))
    await assert.rejects(verify(change), { code: 'invalid' }, name);
  const value = attempt.value as { submitBefore: number; missingUntil: number };
  const farther = (missingUntil: number) =>
    ({
      ...p.change,
      writes: p.change.writes.map((w) =>
        w === attempt ? { ...w, value: { ...w.value, missingUntil } } : w,
      ),
    }) as unknown as JsonObject;
  await verify(farther(clock.now() + 1000));
  await assert.rejects(verify(farther(value.submitBefore + 1000)), { code: 'invalid' });
  await assert.rejects(verify(farther(value.submitBefore + 1001)), { code: 'invalid' });
  // Without the provider retention only the structural checks apply.
  await verify(farther(value.submitBefore + 1001), null);
});

function blockingProvider(processor: MemoryPaymentProcessor, retentionMs: number) {
  const state = {
    lookups: 0,
    submissions: 0,
    gate: null as null | {
      started: PromiseWithResolvers<void>;
      release: PromiseWithResolvers<void>;
    },
  };
  const provider: PaymentProvider = {
    retentionMs,
    lookup: async (input, signal) => {
      state.lookups++;
      const gate = state.gate;
      if (gate) {
        gate.started.resolve();
        await gate.release.promise;
      }
      return processor.lookup(input, signal);
    },
    submit: (input, signal) => {
      state.submissions++;
      return processor.submit(input, signal);
    },
  };
  const block = () => {
    const gate = { started: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
    state.gate = gate;
    return gate;
  };
  return { provider, state, block };
}
async function commitPrepared(
  store: MemoryCommerceStore,
  p: Awaited<ReturnType<typeof prepared>>['prepared'],
) {
  const { tenant, ...batch } = p.change;
  assert.equal(tenant, ctx.tenant);
  await store.commit(
    ctx,
    {
      ...batch,
      operation: {
        namespace: 'checkout',
        target: attemptKey(p.result.attemptId),
        key: id('accept'),
      },
      digest: '0'.repeat(64),
      result: p.result,
    },
    s,
  );
}
async function reconcileAcross(
  service: PaymentService,
  clock: ManualClock,
  block: () => { started: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> },
  attemptId: string,
  advance: number,
) {
  const gate = block();
  const pending = service.reconcile(ctx, attemptId, s);
  await gate.started.promise;
  clock.advance(advance);
  gate.release.resolve();
  return pending;
}
test('a missing lookup that starts before the submission deadline and ends after it stays pending', async () => {
  const { clock, store, processor } = fixture();
  const { provider, state, block } = blockingProvider(processor, 100);
  await using service = new PaymentService(store, provider, clock);
  const { prepared: p } = await prepared(service, clock);
  await commitPrepared(store, p);
  clock.advance(4); // one before submitBefore (15)
  const result = await reconcileAcross(service, clock, block, p.result.attemptId, 2);
  assert.equal(result.status, 'pending');
  assert.equal(state.submissions, 0);
});
for (const [finish, status] of [
  [109, 'failed'],
  [110, 'pending'],
] as const) {
  test(`a missing lookup after the deadline that ends at ${finish} (cutoff 110) is ${status}`, async () => {
    const { clock, store, processor } = fixture();
    const { provider, state, block } = blockingProvider(processor, 100);
    await using service = new PaymentService(store, provider, clock);
    const { prepared: p } = await prepared(service, clock);
    await commitPrepared(store, p);
    clock.advance(40); // 50, after submitBefore
    const result = await reconcileAcross(service, clock, block, p.result.attemptId, finish - 50);
    assert.equal(result.status, status);
    assert.equal(state.submissions, 0);
  });
}
test('a stopped prepared attempt is never submitted and settles from absence after the deadline', async () => {
  const { clock, store, processor } = fixture();
  const { provider, state } = blockingProvider(processor, 100);
  await using service = new PaymentService(store, provider, clock);
  const { prepared: p } = await prepared(service, clock);
  await commitPrepared(store, p);
  const stop = await service.prepareStopAuthorization(ctx, p.result.attemptId, s);
  assert.ok(stop);
  const { tenant, ...batch } = stop;
  assert.equal(tenant, ctx.tenant);
  await store.commit(
    ctx,
    {
      ...batch,
      operation: { namespace: 'checkout', target: attemptKey(p.result.attemptId), key: id('stop') },
      digest: '1'.repeat(64),
      result: {},
    },
    s,
  );
  clock.advance(2);
  assert.equal((await service.reconcile(ctx, p.result.attemptId, s)).status, 'pending');
  assert.equal(state.submissions, 0);
  clock.advance(5);
  assert.equal((await service.reconcile(ctx, p.result.attemptId, s)).status, 'failed');
  assert.equal(state.submissions, 0);
  assert.equal((await service.load(ctx, 'order', s))?.state, 'failed');
});

test('absence after the submission window and retention parks the attempt for reconciliation', async () => {
  const { clock, store } = fixture();
  let lookups = 0;
  await using service = new PaymentService(
    store,
    {
      retentionMs: 1000,
      lookup: async (input) => {
        lookups++;
        return { ...input, status: 'missing' };
      },
      submit: async () => {
        throw Error('lost reply');
      },
    },
    clock,
    { recoveryDelayMs: 1 },
  );
  const pending = await service.execute(c('authorize', 0), auth, s);
  assert.equal(pending.status, 'pending');
  clock.advance(998);
  assert.equal((await service.reconcile(ctx, pending.attemptId, s)).status, 'pending');
  clock.advance(1); // one before the retention cutoff
  assert.deepEqual(await queued(store, 'payment_recovery'), [pending.attemptId]);
  assert.equal((await service.reconcile(ctx, pending.attemptId, s)).status, 'pending');
  clock.advance(1);
  assert.deepEqual(await queued(store, 'payment_recovery'), [pending.attemptId]);
  assert.equal((await service.reconcile(ctx, pending.attemptId, s)).status, 'pending');
  assert.deepEqual(await queued(store, 'payment_recovery'), []);
  assert.deepEqual(await queued(store, 'payment_reconciliation'), [pending.attemptId]);
  assert.equal((await events(store, 'attempt.parked')).length, 1);
  const before = await events(store);
  assert.equal((await service.reconcile(ctx, pending.attemptId, s)).status, 'pending');
  assert.deepEqual(await events(store), before);
  assert.ok(lookups >= 3);
  const row = await store.load(ctx, attemptKey(pending.attemptId), s);
  assert.ok(row);
  assert.equal(row.value.vaultId, null);
  await assert.rejects(
    service.resolve(c('resolve', row.version - 1), pending.attemptId, { outcome: 'failed' }, s),
    { code: 'conflict' },
  );
  const resolved = await service.resolve(
    c('resolve', row.version),
    pending.attemptId,
    { outcome: 'failed' },
    s,
  );
  assert.equal(resolved.status, 'failed');
  assert.deepEqual(
    await service.resolve(c('resolve', row.version), pending.attemptId, { outcome: 'failed' }, s),
    resolved,
  );
  assert.equal((await service.load(ctx, 'order', s))?.state, 'failed');
  assert.deepEqual(await queued(store, 'payment_reconciliation'), []);
  assert.deepEqual(await queued(store, 'payment_recovery'), []);
  assert.equal((await events(store, 'attempt.manually_resolved')).length, 1);
});

test('a merchant resolves a pending authorization and a pending refund', async () => {
  const { clock, store, processor } = fixture();
  await using service = new PaymentService(
    store,
    {
      retentionMs: processor.retentionMs,
      lookup: async (input) => ({ ...input, status: 'unknown' }),
      submit: async (input, signal) => {
        await processor.submit(input, signal);
        throw Error('lost reply');
      },
    },
    clock,
  );
  const pending = await service.execute(c('authorize', 0), auth, s);
  assert.equal(pending.status, 'pending');
  const version = (await store.load(ctx, attemptKey(pending.attemptId), s))?.version ?? 0;
  await assert.rejects(
    service.resolve(c('bad', version), pending.attemptId, { outcome: 'succeeded' } as never, s),
    { code: 'invalid' },
  );
  const approved = await service.resolve(
    c('approve', version),
    pending.attemptId,
    { outcome: 'succeeded', externalId: 'merchant_confirmed' },
    s,
  );
  assert.equal(approved.status, 'succeeded');
  const payment = await service.load(ctx, 'order', s);
  assert.equal(payment?.state, 'authorized');
  assert.equal(payment?.authorization, 'merchant_confirmed');
  assert.deepEqual(await queued(store, 'payment_recovery'), []);
  await assert.rejects(
    service.resolve(c('again', version + 1), pending.attemptId, { outcome: 'failed' }, s),
    { code: 'invalid' },
  );
  // Capture and refund through a processor that answers, then lose a refund reply.
  await using direct = new PaymentService(
    store,
    {
      retentionMs: processor.retentionMs,
      lookup: async (input) => ({ ...input, status: 'missing' }),
      submit: async ({ vaultId: _v, submitBefore: _s, ...input }) => ({
        ...input,
        status: 'succeeded',
        externalId: `x_${input.kind}`,
      }),
    },
    clock,
  );
  const capture = await direct.execute(
    c('capture', approved.paymentVersion),
    { kind: 'capture', paymentId: 'order' },
    s,
  );
  assert.equal(capture.paymentState, 'captured');
  const refund = await service.execute(
    c('refund', capture.paymentVersion),
    {
      kind: 'refund',
      paymentId: 'order',
      refundId: 'return',
      lines: [{ component: 'line', units: 1 }],
    },
    s,
  );
  assert.equal(refund.status, 'pending');
  assert.equal((await service.load(ctx, 'order', s))?.components[0]?.reserved, 1);
  const refundVersion = (await store.load(ctx, attemptKey(refund.attemptId), s))?.version ?? 0;
  const failed = await service.resolve(
    c('refund_failed', refundVersion),
    refund.attemptId,
    { outcome: 'failed' },
    s,
  );
  assert.equal(failed.status, 'failed');
  const released = await service.load(ctx, 'order', s);
  assert.deepEqual(released?.components[0], {
    id: 'line',
    units: 3,
    minor: '10',
    returned: 0,
    reserved: 0,
  });
  assert.equal((await store.load(ctx, { kind: 'refund', id: 'return' }, s))?.value.state, 'failed');
  assert.equal((await events(store, 'attempt.manually_resolved')).length, 2);
});

test('two attempts that receive the same processor operation park instead of retrying forever', async () => {
  const { clock, store, processor } = fixture();
  const same = (reply: ProcessorOutcome): ProcessorOutcome =>
    reply.kind === 'authorize' && reply.status === 'succeeded'
      ? { ...reply, externalId: 'shared' }
      : reply;
  await using service = new PaymentService(
    store,
    {
      retentionMs: processor.retentionMs,
      lookup: async (input, signal) => same(await processor.lookup(input, signal)),
      submit: async (input, signal) => same(await processor.submit(input, signal)),
    },
    clock,
  );
  const first = await service.execute(c('first', 0), auth, s);
  assert.equal(first.status, 'succeeded');
  const second = service.execute(c('second', 0), { ...auth, paymentId: 'another' }, s);
  await assert.rejects(second, (error) => error instanceof ReconciliationRequiredError);
  await assert.rejects(second, { code: 'reconciliation', retry: 'reconcile' });
  const attempts = await queued(store, 'payment_reconciliation');
  assert.equal(attempts.length, 1);
  const attemptId = attempts[0]!;
  assert.deepEqual(await queued(store, 'payment_recovery'), []);
  const before = await events(store);
  await assert.rejects(service.reconcile(ctx, attemptId, s), { code: 'reconciliation' });
  assert.deepEqual(await events(store), before);
  assert.equal((await events(store, 'attempt.parked')).length, 1);
  assert.equal((await service.load(ctx, 'another', s))?.state, 'authorizing');
});

test('a collision settled by a merchant during parking returns that outcome', async () => {
  const { clock, store, processor } = fixture();
  const same = (reply: ProcessorOutcome): ProcessorOutcome =>
    reply.kind === 'authorize' && reply.status === 'succeeded'
      ? { ...reply, externalId: 'shared' }
      : reply;
  let race = true;
  const racing: CommerceStore = {
    load: store.load.bind(store),
    receipt: store.receipt.bind(store),
    due: store.due.bind(store),
    commit: async (scope, change, signal) => {
      if (race && change.operation.key.startsWith('park_')) {
        race = false;
        // A merchant resolves the attempt between the collision and its parking commit.
        const target = change.operation.target;
        const row = await store.load(scope, target, signal);
        await service.resolve(
          c('merchant', row!.version),
          target.id,
          { outcome: 'failed' },
          signal,
        );
      }
      return store.commit(scope, change, signal);
    },
  };
  const service = new PaymentService(
    racing,
    {
      retentionMs: processor.retentionMs,
      lookup: async (input, signal) => same(await processor.lookup(input, signal)),
      submit: async (input, signal) => same(await processor.submit(input, signal)),
    },
    clock,
  );
  try {
    assert.equal((await service.execute(c('first', 0), auth, s)).status, 'succeeded');
    const second = await service.execute(c('second', 0), { ...auth, paymentId: 'another' }, s);
    assert.equal(race, false);
    assert.equal(second.status, 'failed');
    assert.equal((await events(store, 'attempt.parked')).length, 0);
  } finally {
    await service.close();
  }
});

test('aborted signals refuse every service method before any effect', async () => {
  const { clock, store, processor } = fixture();
  await using service = new PaymentService(store, processor, clock);
  const approval = await service.execute(c('authorize', 0), auth, s);
  const aborted = AbortSignal.abort();
  const before = await events(store);
  const calls: [string, () => Promise<unknown>][] = [
    [
      'execute',
      () => service.execute(c('capture', 2), { kind: 'capture', paymentId: 'order' }, aborted),
    ],
    ['reconcile', () => service.reconcile(ctx, approval.attemptId, aborted)],
    ['observeExpiry', () => service.observeExpiry(ctx, approval.attemptId, aborted)],
    ['reverse', () => service.reverse(ctx, 'order', aborted)],
    ['load', () => service.load(ctx, 'order', aborted)],
    ['attempt', () => service.attempt(ctx, approval.attemptId, aborted)],
    ['prepareStop', () => service.prepareStopAuthorization(ctx, approval.attemptId, aborted)],
    [
      'prepare',
      () => service.prepareAuthorization(c('p', 0), { ...auth, paymentId: 'p' }, 99, aborted),
    ],
    [
      'resolve',
      () => service.resolve(c('r', 1), approval.attemptId, { outcome: 'failed' }, aborted),
    ],
  ];
  for (const [name, call] of calls) await assert.rejects(call(), { code: 'aborted' }, name);
  assert.deepEqual(await events(store), before);
});

for (const method of ['execute', 'reconcile', 'reverse'] as const) {
  test(`aborting ${method} during a provider call leaves state unchanged`, async () => {
    const { clock, store, processor } = fixture();
    await using service = new PaymentService(store, processor, clock);
    const approval = await service.execute(c('authorize', 0), auth, s);
    const started = Promise.withResolvers<void>();
    const hang = (signal: AbortSignal) =>
      new Promise<never>((_, reject) => {
        started.resolve();
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    await using worker = new PaymentService(
      store,
      {
        retentionMs: processor.retentionMs,
        lookup: (_i, signal) => hang(signal),
        submit: (_i, signal) => hang(signal),
      },
      clock,
    );
    const before = await events(store);
    const controller = new AbortController();
    const call =
      method === 'execute'
        ? worker.execute(
            c('capture', 2),
            { kind: 'capture', paymentId: 'order' },
            controller.signal,
          )
        : method === 'reconcile'
          ? worker.reconcile(ctx, approval.attemptId, controller.signal)
          : worker.reverse(ctx, 'order', controller.signal);
    await started.promise;
    controller.abort();
    await assert.rejects(call, { code: 'aborted' });
    if (method === 'reconcile') assert.deepEqual(await events(store), before);
    else {
      // The operation start committed before the provider call; its outcome stays pending.
      const payment = await worker.load(ctx, 'order', s);
      assert.ok(payment?.active);
      assert.equal((await worker.attempt(ctx, payment.active, s))?.status, 'pending');
    }
  });
}

test('constructor limits are validated and admission respects the snapshot limit', async () => {
  const { clock, store, processor } = fixture();
  assert.throws(
    () => new PaymentService(store, processor, clock, { component: 3 } as never),
    TypeError,
  );
  assert.throws(
    () => new PaymentService(store, processor, clock, { components: 10001 }),
    RangeError,
  );
  assert.throws(
    () => new PaymentService(store, processor, clock, { components: 100, snapshotBytes: 7423 }),
    RangeError,
  );
  assert.throws(
    () => new PaymentService(store, processor, clock, {}, { reversal: { workKind: 'bad kind' } }),
    TypeError,
  );
  assert.throws(
    () => new PaymentService(store, processor, clock, {}, { other: 1 } as never),
    TypeError,
  );
  await using service = new PaymentService(store, processor, clock, {
    components: 100,
    snapshotBytes: 7424,
  });
  assert.equal(service.maxComponents, 100);
  assert.equal(service.retentionMs, processor.retentionMs);
  const unit = money(1n, usd);
  const components = Array.from({ length: 40 }, (_, i) => ({
    id: `${'c'.repeat(120)}_${i}`,
    units: 1,
    amount: unit,
  }));
  await assert.rejects(
    service.execute(c('large', 0), { ...auth, amount: money(40n, usd), components }, s),
    { code: 'capacity' },
  );
  const short = components.map((x, i) => ({ ...x, id: `c${i}` }));
  const ok = await service.execute(
    c('small', 0),
    { ...auth, amount: money(40n, usd), components: short },
    s,
  );
  assert.equal(ok.status, 'succeeded');
});

test('stored refund rows are decoded against an allowlist', async () => {
  const { clock, store, processor } = fixture();
  await using service = new PaymentService(store, processor, clock);
  await service.execute(c('authorize', 0), auth, s);
  await service.execute(c('capture', 2), { kind: 'capture', paymentId: 'order' }, s);
  await using lossy = new PaymentService(
    store,
    {
      retentionMs: processor.retentionMs,
      lookup: async (input) => ({ ...input, status: 'unknown' }),
      submit: async (input, signal) => {
        await processor.submit(input, signal);
        throw Error('lost');
      },
    },
    clock,
  );
  const refund = await lossy.execute(
    c('refund', 4),
    {
      kind: 'refund',
      paymentId: 'order',
      refundId: 'return',
      lines: [{ component: 'line', units: 1 }],
    },
    s,
  );
  const load = store.load.bind(store);
  store.load = async (...args) => {
    const row = await load(...args);
    return row && args[1].kind === 'refund' ? { ...row, value: { ...row.value, note: 'x' } } : row;
  };
  await assert.rejects(service.reconcile(ctx, refund.attemptId, s), { code: 'invalid' });
  store.load = load;
  assert.equal((await service.reconcile(ctx, refund.attemptId, s)).status, 'succeeded');
});

test('reversal uses the caller-supplied work names', async () => {
  const { clock, store, processor } = fixture();
  const names = {
    commandPrefix: 'return_cancel',
    workKind: 'return_refund_work',
    workFact: 'return.refund_scheduled',
  };
  await using service = new PaymentService(store, processor, clock, {}, { reversal: names });
  await service.execute(c('authorize', 0), auth, s);
  await service.execute(c('capture', 2), { kind: 'capture', paymentId: 'order' }, s);
  await using lossy = new PaymentService(
    store,
    {
      retentionMs: processor.retentionMs,
      lookup: async (input) => ({ ...input, status: 'unknown' }),
      submit: async (input, signal) => {
        await processor.submit(input, signal);
        throw Error('lost');
      },
    },
    clock,
    {},
    { reversal: names },
  );
  const pending = await lossy.reverse(ctx, 'order', s);
  assert.equal(pending.components[0]?.reserved, 3);
  assert.ok(await store.load(ctx, { kind: 'return_refund_work', id: 'order' }, s));
  assert.equal(await store.load(ctx, { kind: 'order_refund_work', id: 'order' }, s), null);
  assert.equal((await events(store, 'return.refund_scheduled')).length, 1);
  const done = await service.reverse(ctx, 'order', s);
  assert.equal(done.components[0]?.returned, 3);
});

test('memory processor fixtures forget after retention, expire approvals and answer pending', async () => {
  await testPaymentProvider(() => new MemoryPaymentProcessor(new ManualClock()), s, {
    challenge: () => new MemoryPaymentProcessor(new ManualClock(), { authorization: 'challenge' }),
  });
  const clock = new ManualClock(0);
  await using processor = new MemoryPaymentProcessor(clock, {
    retentionMs: 100,
    forgetAfterRetention: true,
  });
  const lookup: AttemptLookup = {
    tenant: 'shop',
    account: 'merchant',
    paymentId: 'order',
    attemptId: 'a',
    kind: 'authorize',
    amount: { currency: 'USD', minor: '5' },
    parent: null,
  };
  const reply = await processor.submit(
    { ...lookup, kind: 'authorize', parent: null, vaultId: 'vm_fixture', submitBefore: 50 },
    s,
  );
  assert.equal(reply.status, 'succeeded');
  processor.answerLookups(lookup, 'pending');
  assert.equal((await processor.lookup(lookup, s)).status, 'pending');
  processor.answerLookups(lookup, 'unknown');
  assert.equal((await processor.lookup(lookup, s)).status, 'unknown');
  processor.answerLookups(lookup, null);
  await processor.expire(lookup, s);
  const expired = await processor.lookup(lookup, s);
  assert.equal(expired.status, 'expired');
  assert.equal(expired.externalId, reply.externalId);
  const capture = {
    ...lookup,
    kind: 'capture' as const,
    attemptId: 'cap',
    parent: reply.externalId!,
    vaultId: null,
    submitBefore: 50,
  };
  assert.equal((await processor.submit(capture, s)).status, 'declined');
  clock.advance(99);
  assert.equal((await processor.lookup(lookup, s)).status, 'expired');
  clock.advance(1);
  assert.equal((await processor.lookup(lookup, s)).status, 'missing');
  assert.throws(
    () => new MemoryPaymentProcessor(clock, { forgetAfterRetention: 1 as never }),
    TypeError,
  );
});

test('a missing attempt cannot submit on behalf of another active authorization', async () => {
  const { clock, store, processor } = fixture();
  const { provider, state } = blockingProvider(processor, 100);
  await using service = new PaymentService(store, provider, clock);
  const { prepared: p } = await prepared(service, clock);
  await commitPrepared(store, p);
  const load = store.load.bind(store);
  store.load = async (...args) => {
    const row = await load(...args);
    return args[1].kind === 'payment' && row
      ? { ...row, value: { ...row.value, active: 'another_attempt' } }
      : row;
  };
  await assert.rejects(service.reconcile(ctx, p.result.attemptId, s), { code: 'invalid' });
  assert.equal(state.submissions, 0);
});
test('absence cannot decline an older attempt without a preparation timestamp', async () => {
  const { clock, store, processor } = fixture();
  const { provider, state } = blockingProvider(processor, 100);
  await using service = new PaymentService(store, provider, clock);
  const { prepared: p } = await prepared(service, clock);
  const writes = p.change.writes.map((w) => {
    if (w.key.kind !== 'payment_attempt') return w;
    const { preparedAt: _at, ...value } = w.value;
    return { ...w, value };
  });
  await commitPrepared(store, { ...p, change: { ...p.change, writes } });
  clock.advance(6);
  assert.equal((await service.reconcile(ctx, p.result.attemptId, s)).status, 'pending');
  assert.equal(state.submissions, 0);
});

test('a restarted processor with shorter retention cannot receive another submission', async () => {
  const { store, clock, processor } = fixture();
  let submissions = 0;
  const provider: PaymentProvider = {
    retentionMs: 1000,
    lookup: async (l) => ({ ...l, status: 'missing' }),
    submit: async (cmd, signal) => {
      submissions++;
      await processor.submit(cmd, signal);
      throw Error('reply lost');
    },
  };
  await using first = new PaymentService(store, provider, clock);
  const pending = await first.execute(c('start', 0), auth, s);
  clock.advance(20);
  await using second = new PaymentService(store, { ...provider, retentionMs: 10 }, clock);
  await second.reconcile(ctx, pending.attemptId, s);
  assert.equal(submissions, 1);
  assert.deepEqual(await queued(store, 'payment_reconciliation'), [pending.attemptId]);
});
