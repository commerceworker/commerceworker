import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { JsonObject } from '@commerceworker/events';
import { MemoryCommerceStore } from '@commerceworker/events/testing';
import { currency, money } from '@commerceworker/money';
import {
  type AttemptLookup,
  decidePayment,
  decideRefund,
  type PaymentAction,
  type PaymentProvider,
  PaymentService,
  paymentAttemptId,
} from '@commerceworker/payment';
import { MemoryPaymentProcessor, testPaymentProvider } from '@commerceworker/payment/testing';
import { type Context, id } from '@commerceworker/util';
import { ManualClock } from '@commerceworker/util/testing';

const ctx: Context = { tenant: id('shop'), correlation: id('test') },
  s = new AbortController().signal;
const c = (key: string, expected: number) => ({ ctx, expected, key: id<'command'>(key) });
const usd = currency('USD');
const auth: PaymentAction = {
  kind: 'authorize',
  paymentId: 'order',
  account: 'merchant',
  amount: money(10n, usd),
  method: { tenant: 'shop', account: 'merchant', vaultId: 'vm_CANARY' },
  components: [{ id: 'line', units: 3, amount: money(10n, usd) }],
};
function setup(mode: 'approve' | 'decline' | 'challenge' = 'approve') {
  const clock = new ManualClock(10);
  const store = new MemoryCommerceStore(clock, { replayMs: 5 });
  const provider = new MemoryPaymentProcessor(clock, { authorization: mode });
  return { clock, store, provider, service: new PaymentService(store, provider, clock) };
}
test('processor contract and decision guards', async () => {
  await testPaymentProvider(() => new MemoryPaymentProcessor(new ManualClock()), s);
  assert.equal(decidePayment('authorized', 'expired'), 'expired');
  assert.equal(decidePayment('capturing', 'declined'), 'authorized');
  assert.equal(decideRefund('requested', 'withdraw'), 'cancelled');
  assert.throws(() => decidePayment('captured', 'capture'));
  assert.throws(() => decideRefund('cancelled', 'reserve'));
});
test('processor conformance detects a late effect even if the submission response is lost', async () => {
  for (const kind of ['authorize', 'capture', 'void', 'refund'] as const) {
    const inner = new MemoryPaymentProcessor(new ManualClock());
    let lateEffect = false;
    const faulty: PaymentProvider = {
      retentionMs: inner.retentionMs,
      lookup: (input, s) => inner.lookup(input, s),
      submit: async (input, s) => {
        if (input.kind !== kind || input.submitBefore !== 0) return inner.submit(input, s);
        const reply = await inner.submit({ ...input, submitBefore: Number.MAX_SAFE_INTEGER }, s);
        lateEffect = reply.status === 'succeeded';
        throw Error('Lost response');
      },
    };
    await assert.rejects(
      testPaymentProvider(() => faulty, s),
      { code: 'invalid' },
    );
    assert.equal(lateEffect, true);
    await inner.close(s);
  }
});
test('processor conformance requires refund lookup to recover the original settlement', async () => {
  await using processor = new MemoryPaymentProcessor(new ManualClock());
  const losesRefund: PaymentProvider = {
    retentionMs: processor.retentionMs,
    submit: (input, signal) => processor.submit(input, signal),
    lookup: async (input, signal) => {
      const reply = await processor.lookup(input, signal);
      return input.kind === 'refund' && reply.status === 'succeeded'
        ? { ...input, status: 'missing' }
        : reply;
    },
  };
  await assert.rejects(
    testPaymentProvider(() => losesRefund, s),
    { code: 'invalid' },
  );
});
test('durable attempts survive receipt expiry and competing capture/void commands', async () => {
  const { clock, provider, store, service } = setup();
  const a = await service.execute(c('authorize', 0), auth, s);
  assert.equal(a.paymentState, 'authorized');
  clock.advance(10);
  const restart = new PaymentService(store, provider, clock);
  assert.deepEqual(await restart.execute(c('authorize', 0), auth, s), a);
  await assert.rejects(
    restart.execute(
      c('authorize', 0),
      { ...auth, method: { ...auth.method, vaultId: 'vm_other' } },
      s,
    ),
    { code: 'idempotency' },
  );
  const [l, r] = await Promise.allSettled([
    restart.execute(c('cap', 2), { kind: 'capture', paymentId: 'order' }, s),
    service.execute(c('void', 2), { kind: 'void', paymentId: 'order' }, s),
  ]);
  assert.equal([l, r].filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(await service.load({ ...ctx, tenant: id('elsewhere') }, 'order', s), null);
  assert.doesNotMatch(JSON.stringify((await store.read(ctx, null, 200, s)).items), /vm_CANARY/);
  assert.doesNotMatch(
    JSON.stringify(await store.load(ctx, { kind: 'payment_attempt', id: a.attemptId }, s)),
    /vm_CANARY/,
  );
  await service.close();
  await restart[Symbol.asyncDispose]();
  await provider.close();
});
for (const captured of [false, true]) {
  test(`reversal recovers a ${captured ? 'capture' : 'hold'} when the caller used the cancellation key`, async () => {
    const { service, clock, provider, store } = setup();
    const command = c(captured ? 'order_cancel_4' : 'order_cancel_2', 0);
    const approval = await service.execute(command, auth, s);
    if (captured)
      await service.execute(
        c('capture', approval.paymentVersion),
        { kind: 'capture', paymentId: 'order' },
        s,
      );
    clock.advance(10);
    await using worker = new PaymentService(store, provider, clock);
    const first = await worker.reverse(ctx, 'order', s);
    assert.equal(first.state, captured ? 'captured' : 'voided');
    assert.equal(first.components[0]?.returned, captured ? 3 : 0);
    assert.deepEqual(await service.reverse(ctx, 'order', s), first);
    assert.deepEqual(await worker.execute(command, auth, s), approval);
    const events = await store.read(ctx, null, 200, s);
    assert.equal(
      events.items.filter((e) => e.type === 'processor.claimed').length,
      captured ? 3 : 2,
    );
  });
}
test('a worker finishes a pending cancellation refund recorded with a legacy attempt ID', async () => {
  const { service, provider, clock, store } = setup();
  await service.execute(c('authorize', 0), auth, s);
  await service.execute(c('capture', 2), { kind: 'capture', paymentId: 'order' }, s);
  const command = c('order_cancel_4', 4);
  const attemptId = await paymentAttemptId(command, 'order', s);
  const work = { kind: 'order_refund_work', id: 'order' };
  await store.commit(
    ctx,
    {
      operation: { namespace: work.kind, target: work, key: command.key },
      digest: '0'.repeat(64),
      guards: [{ key: work, expected: 0 }],
      writes: [{ key: work, schemaVersion: 1, value: { attemptId } }],
      facts: [
        { key: work, schemaVersion: 1, type: 'order.refund_scheduled', payload: { attemptId } },
      ],
      due: [],
      result: { attemptId },
    },
    s,
  );
  let calls = 0;
  await using interrupted = new PaymentService(
    store,
    {
      retentionMs: provider.retentionMs,
      lookup: (input, signal) => provider.lookup(input, signal),
      submit: async (input, signal) => {
        calls++;
        await provider.submit(input, signal);
        throw Error('Lost reply');
      },
    },
    clock,
  );
  const pending = await interrupted.execute(
    command,
    {
      kind: 'refund',
      paymentId: 'order',
      refundId: attemptId,
      lines: [{ component: 'line', units: 3 }],
    },
    s,
  );
  assert.equal(pending.status, 'pending');
  const reversed = await interrupted.reverse(ctx, 'order', s);
  assert.equal(reversed.components[0]?.returned, 3);
  assert.equal((await service.attempt(ctx, attemptId, s))?.status, 'succeeded');
  assert.equal(
    (await store.load(ctx, { kind: 'refund', id: attemptId }, s))?.value.state,
    'succeeded',
  );
  assert.equal(calls, 1);
});
test('a caller refund ID cannot occupy the record for a later reversal', async () => {
  const { service } = setup();
  await service.execute(c('authorize', 0), auth, s);
  await service.execute(c('capture', 2), { kind: 'capture', paymentId: 'order' }, s);
  const refundId = `reversal_${await paymentAttemptId(c('order_cancel_6', 6), 'order', s)}`;
  const partial = await service.execute(
    c('partial', 4),
    {
      kind: 'refund',
      paymentId: 'order',
      refundId,
      lines: [{ component: 'line', units: 1 }],
    },
    s,
  );
  assert.equal(partial.amount.minor, '3');
  const reversed = await service.reverse(ctx, 'order', s);
  assert.equal(reversed.components[0]?.returned, 3);
  assert.deepEqual(await service.attempt(ctx, partial.attemptId, s), partial);
  assert.equal((await service.attempt(ctx, refundId, s))?.amount.minor, '7');
});
test('partial refunds return every captured cent and cannot reserve one component twice', async () => {
  const { service } = setup();
  await service.execute(c('auth', 0), auth, s);
  const cap = await service.execute(c('cap', 2), { kind: 'capture', paymentId: 'order' }, s);
  const refund = (name: string) => ({
    kind: 'refund' as const,
    paymentId: 'order',
    refundId: name,
    lines: [{ component: 'line', units: 1 }],
  });
  const race = await Promise.allSettled(
    ['a', 'b'].map((name) => service.execute(c(name, cap.paymentVersion), refund(name), s)),
  );
  assert.equal(race.filter((r) => r.status === 'fulfilled').length, 1);
  const first = race.find((r) => r.status === 'fulfilled')!;
  assert.ok(first.status === 'fulfilled');
  let version = first.value.paymentVersion;
  const minors = [first.value.amount.minor];
  for (const name of ['second', 'third']) {
    const result = await service.execute(c(name, version), refund(name), s);
    version = result.paymentVersion;
    minors.push(result.amount.minor);
  }
  assert.deepEqual(minors, ['3', '3', '4']);
  assert.equal((await service.load(ctx, 'order', s))?.components[0]?.returned, 3);
  await assert.rejects(service.execute(c('over', version), refund('fourth'), s));
});
test('challenge is private and reconciliation only accepts matched outcomes', async () => {
  const { service, provider, store } = setup('challenge');
  const result = await service.execute(c('auth', 0), auth, s);
  assert.equal(result.status, 'requires_action');
  assert.ok(result.challengeRef);
  const stored = await store.load(ctx, { kind: 'payment_attempt', id: result.attemptId }, s);
  assert.ok(stored);
  assert.doesNotMatch(JSON.stringify(stored), /action_/);
  await provider.confirm(stored.value.lookup as AttemptLookup, true, s);
  await assert.rejects(service.reconcile(ctx, result.attemptId, s, 'wrong'));
  const ok = await service.reconcile(ctx, result.attemptId, s, 'merchant');
  assert.equal(ok.paymentState, 'authorized');
  const decl = setup('decline');
  assert.equal((await decl.service.execute(c('refused', 0), auth, s)).paymentState, 'failed');
  const forged = setup();
  const wrapper: PaymentProvider = {
    retentionMs: 1000,
    lookup: async (l) => ({ ...l, status: 'missing' }),
    submit: async (cmd) => ({ ...(await forged.provider.submit(cmd, s)), account: 'elsewhere' }),
  };
  const p = new PaymentService(forged.store, wrapper, forged.clock);
  assert.equal((await p.execute(c('bad', 0), auth, s)).status, 'pending');
  assert.equal((await p.load(ctx, 'order', s))?.authorization, null);
});
test('unknown outcome survives timeout, rejection, and provider retention boundary', async () => {
  const { clock, store } = setup();
  let calls = 0;
  const provider: PaymentProvider = {
    retentionMs: 10,
    lookup: async (l) => ({ ...l, status: 'missing' }),
    submit: async () => {
      calls++;
      throw Error('card-secret-CANARY');
    },
  };
  const service = new PaymentService(store, provider, clock);
  const r = await service.execute(c('lost', 0), auth, s);
  assert.equal(r.status, 'pending');
  clock.advance(10);
  assert.deepEqual(await service.reconcile(ctx, r.attemptId, s), r);
  assert.equal(calls, 1);
  await assert.rejects(
    service.execute(
      c('wrong', 0),
      { ...auth, method: { ...auth.method, account: 'incorrect' } },
      s,
    ),
  );
  await assert.rejects(
    service.execute(
      c('wrong', 0),
      { ...auth, method: { ...auth.method, vaultId: '4111111111111111' } },
      s,
    ),
  );
  assert.doesNotMatch(JSON.stringify(await store.read(ctx, null, 100, s)), /CANARY/);
});
test('failed refund releases its reserved units; void and full replay are terminal', async () => {
  const { store, provider, clock } = setup();
  const failRefund: PaymentProvider = {
    retentionMs: 1000,
    lookup: (i, s) => provider.lookup(i, s),
    submit: async (input, signal) => {
      if (input.kind !== 'refund') return provider.submit(input, signal);
      const { vaultId: _vault, submitBefore: _deadline, ...lookup } = input;
      return { ...lookup, status: 'declined' };
    },
  };
  const service = new PaymentService(store, failRefund, clock);
  await service.execute(c('a', 0), auth, s);
  await service.execute(c('c', 2), { kind: 'capture', paymentId: 'order' }, s);
  const result = await service.execute(
    c('r', 4),
    {
      kind: 'refund',
      paymentId: 'order',
      refundId: 'refund',
      lines: [{ component: 'line', units: 2 }],
    },
    s,
  );
  assert.equal(result.status, 'failed');
  assert.equal((await service.load(ctx, 'order', s))?.components[0]?.reserved, 0);
  const other = setup();
  await other.service.execute(c('a', 0), auth, s);
  assert.equal(
    (await other.service.execute(c('v', 2), { kind: 'void', paymentId: 'order' }, s)).paymentState,
    'voided',
  );
});
for (const kind of ['authorize', 'capture', 'void', 'refund'] as const) {
  test(`a late confirmed ${kind} settles after another worker records an unknown lookup`, async () => {
    const { store, provider, clock, service } = setup();
    let version = 0;
    if (kind !== 'authorize')
      version = (await service.execute(c('auth', version), auth, s)).paymentVersion;
    if (kind === 'refund') {
      const capture = await service.execute(
        c('capture', version),
        { kind: 'capture', paymentId: 'order' },
        s,
      );
      version = capture.paymentVersion;
    }
    const submitted = Promise.withResolvers<string>();
    const release = Promise.withResolvers<void>();
    let submissions = 0;
    const adapter: PaymentProvider = {
      retentionMs: provider.retentionMs,
      lookup: (input, signal) =>
        input.kind === kind && submissions > 0
          ? Promise.resolve({ ...input, status: 'unknown' })
          : provider.lookup(input, signal),
      submit: async (input, signal) => {
        const reply = await provider.submit(input, signal);
        if (input.kind === kind) {
          submissions++;
          submitted.resolve(input.attemptId);
          await release.promise;
        }
        return reply;
      },
    };
    await using worker = new PaymentService(store, adapter, clock);
    const command = c('settle', version);
    const action: PaymentAction =
      kind === 'refund'
        ? {
            kind,
            paymentId: 'order',
            refundId: 'partial',
            lines: [{ component: 'line', units: 1 }],
          }
        : kind === 'authorize'
          ? auth
          : { kind, paymentId: 'order' };
    const pending = worker.execute(command, action, s);
    const attemptId = await submitted.promise;
    try {
      assert.equal((await worker.reconcile(ctx, attemptId, s)).status, 'pending');
    } finally {
      release.resolve();
    }
    const settled = await pending;
    assert.equal(settled.status, 'succeeded');
    assert.deepEqual(await worker.execute(command, action, s), settled);
    assert.equal(submissions, 1);
    const payment = await worker.load(ctx, 'order', s);
    assert.ok(payment);
    assert.equal(
      payment.state,
      { authorize: 'authorized', capture: 'captured', void: 'voided', refund: 'captured' }[kind],
    );
    assert.deepEqual(payment.components, [
      { id: 'line', minor: '10', units: 3, returned: kind === 'refund' ? 1 : 0, reserved: 0 },
    ]);
  });
}
for (const lateStatus of ['succeeded', 'declined', 'missing'] as const) {
  test(`a concurrent challenge preserves the meaning of a late ${lateStatus} lookup`, async () => {
    const { store, clock, service } = setup();
    const prepared = await service.prepareAuthorization(c('accept', 0), auth, clock.now() + 5, s);
    const { tenant, ...batch } = prepared.change;
    assert.equal(tenant, ctx.tenant);
    const attemptId = prepared.result.attemptId;
    await store.commit(
      ctx,
      {
        ...batch,
        operation: {
          namespace: 'checkout',
          target: { kind: 'payment_attempt', id: attemptId },
          key: id('accept'),
        },
        digest: '0'.repeat(64),
        result: prepared.result,
      },
      s,
    );
    clock.advance(5);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let lookups = 0;
    let submissions = 0;
    await using worker = new PaymentService(
      store,
      {
        retentionMs: 86400000,
        lookup: async (input) => {
          if (++lookups === 1) {
            started.resolve();
            await release.promise;
            return lateStatus === 'succeeded'
              ? { ...input, status: lateStatus, externalId: 'approval' }
              : { ...input, status: lateStatus };
          }
          return {
            ...input,
            kind: 'authorize',
            status: 'challenge',
            challengeRef: 'private_action',
          };
        },
        submit: async () => {
          submissions++;
          assert.fail('Submission deadline has passed');
        },
      },
      clock,
    );
    const late = worker.reconcile(ctx, attemptId, s);
    await started.promise;
    try {
      assert.equal((await worker.reconcile(ctx, attemptId, s)).status, 'requires_action');
    } finally {
      release.resolve();
    }
    const result = await late;
    const expected = {
      succeeded: 'authorized',
      declined: 'failed',
      missing: 'requires_action',
    } as const;
    assert.equal(result.paymentState, expected[lateStatus]);
    assert.deepEqual(await worker.attempt(ctx, attemptId, s), result);
    assert.equal((await worker.load(ctx, 'order', s))?.state, expected[lateStatus]);
    assert.equal(lookups, 2);
    assert.equal(submissions, 0);
  });
}
test('authorization expiry is scoped to the original approval and fenced against later capture', async () => {
  const { provider, store, clock } = setup();
  let expired = false,
    wrong = false;
  const service = new PaymentService(
    store,
    {
      retentionMs: 1000,
      submit: (input, s) => provider.submit(input, s),
      lookup: async (input, s) => {
        const r = await provider.lookup(input, s);
        return expired && input.kind === 'authorize' && r.externalId
          ? {
              ...r,
              kind: 'authorize',
              status: 'expired',
              externalId: wrong ? 'wrong' : r.externalId,
            }
          : r;
      },
    },
    clock,
  );
  const a = await service.execute(c('a', 0), auth, s);
  const b = await service.execute(c('b', 0), { ...auth, paymentId: 'another' }, s);
  await service.execute(c('capture', 2), { kind: 'capture', paymentId: 'another' }, s);
  expired = true;
  wrong = true;
  assert.deepEqual(await service.reconcile(ctx, a.attemptId, s), a);
  assert.equal((await service.load(ctx, 'order', s))?.state, 'authorized');
  const mismatch = await service.observeExpiry(ctx, a.attemptId, s);
  assert.equal(mismatch.status, 'inconclusive');
  assert.equal(mismatch.status === 'inconclusive' && mismatch.reason, 'mismatch');
  wrong = false;
  assert.deepEqual(await service.reconcile(ctx, a.attemptId, s), a);
  assert.equal((await service.load(ctx, 'order', s))?.state, 'expired');
  await service.reconcile(ctx, b.attemptId, s);
  assert.equal((await service.load(ctx, 'another', s))?.state, 'captured');
});
test('zero-cent partial refunds consume units locally and the last unit receives the remainder', async () => {
  const { provider, clock, store } = setup();
  let calls = 0;
  const service = new PaymentService(
    store,
    {
      retentionMs: 1000,
      lookup: (l, s) => provider.lookup(l, s),
      submit: (l, s) => {
        if (l.kind === 'refund') calls++;
        return provider.submit(l, s);
      },
    },
    clock,
  );
  const amount = money(1n, usd);
  await service.execute(
    c('a', 0),
    { ...auth, amount, components: [{ id: 'line', units: 2, amount }] },
    s,
  );
  const cap = await service.execute(c('c', 2), { kind: 'capture', paymentId: 'order' }, s);
  const refund = {
    kind: 'refund' as const,
    paymentId: 'order',
    refundId: 'one',
    lines: [{ component: 'line', units: 1 }],
  };
  const first = await service.execute(c('r1', cap.paymentVersion), refund, s);
  assert.equal(first.amount.minor, '0');
  assert.equal(calls, 0);
  const last = await service.execute(
    c('r2', first.paymentVersion),
    { ...refund, refundId: 'two' },
    s,
  );
  assert.equal(last.amount.minor, '1');
  assert.equal(calls, 1);
});

test('refund recovery preserves reserved units when the pending record disagrees with the attempt', async () => {
  const { service, store, provider, clock } = setup();
  await service.execute(c('auth', 0), auth, s);
  await service.execute(c('capture', 2), { kind: 'capture', paymentId: 'order' }, s);
  let submissions = 0;
  await using worker = new PaymentService(
    store,
    {
      retentionMs: provider.retentionMs,
      lookup: (lookup, signal) => provider.lookup(lookup, signal),
      submit: async (input, signal) => {
        submissions++;
        await provider.submit(input, signal);
        throw Error('Lost refund reply');
      },
    },
    clock,
  );
  const command = c('partial', 4);
  const action = {
    kind: 'refund',
    paymentId: 'order',
    refundId: 'return',
    lines: [{ component: 'line', units: 1 }],
  } as const;
  const pending = await worker.execute(command, action, s);
  assert.equal(pending.status, 'pending');
  const checkpoint = (await store.read(ctx, null, 100, s)).checkpoint;
  const load = store.load.bind(store);
  store.load = async (...args) => {
    const row = await load(...args);
    return row && args[1].kind === 'payment'
      ? { ...row, value: { ...row.value, capture: 'other_capture' } }
      : row;
  };
  await assert.rejects(worker.reconcile(ctx, pending.attemptId, s), { code: 'invalid' });
  const mismatches: readonly JsonObject[] = [
    { lines: [{ component: 'line', units: 2 }] },
    { amount: { currency: 'EUR', minor: '3' } },
    { paymentId: 'other' },
    { id: 'other' },
  ];
  for (const patch of mismatches) {
    store.load = async (...args) => {
      const row = await load(...args);
      return row && args[1].kind === 'refund' ? { ...row, value: { ...row.value, ...patch } } : row;
    };
    await assert.rejects(worker.reconcile(ctx, pending.attemptId, s), { code: 'invalid' });
  }
  assert.equal((await service.load(ctx, 'order', s))?.components[0]?.reserved, 1);
  assert.deepEqual((await store.read(ctx, checkpoint, 100, s)).items, []);
  store.load = load;
  const settled = await worker.reconcile(ctx, pending.attemptId, s);
  assert.equal(settled.status, 'succeeded');
  assert.equal((await service.load(ctx, 'order', s))?.components[0]?.returned, 1);
  store.load = async (...args) => {
    const row = await load(...args);
    return row && args[1].kind === 'payment_attempt'
      ? { ...row, value: { ...row.value, lines: [{ component: 'line', units: 2 }] } }
      : row;
  };
  await assert.rejects(worker.execute(command, action, s), { code: 'invalid' });
  store.load = load;
  assert.deepEqual(await worker.execute(command, action, s), settled);
  assert.equal(submissions, 1);
});

test('capture recovery checks the payment authorization before lookup and again before settlement', async () => {
  const { service, store, provider, clock } = setup();
  await service.execute(c('auth', 0), auth, s);
  let submits = 0,
    lookups = 0;
  let corrupt = false,
    changeDuringLookup = false;
  await using worker = new PaymentService(
    store,
    {
      retentionMs: provider.retentionMs,
      lookup: async (input, signal) => {
        lookups++;
        const reply = await provider.lookup(input, signal);
        if (changeDuringLookup) corrupt = true;
        return reply;
      },
      submit: async (input, signal) => {
        submits++;
        await provider.submit(input, signal);
        throw Error('Lost capture reply');
      },
    },
    clock,
  );
  const pending = await worker.execute(c('capture', 2), { kind: 'capture', paymentId: 'order' }, s);
  assert.equal(pending.status, 'pending');
  const checkpoint = (await store.read(ctx, null, 100, s)).checkpoint;
  const load = store.load.bind(store);
  store.load = async (...args) => {
    const row = await load(...args);
    return corrupt && row && args[1].kind === 'payment'
      ? { ...row, value: { ...row.value, authorization: 'other_authorization' } }
      : row;
  };
  corrupt = true;
  await assert.rejects(worker.reconcile(ctx, pending.attemptId, s), { code: 'invalid' });
  assert.equal(lookups, 1);
  corrupt = false;
  changeDuringLookup = true;
  await assert.rejects(worker.reconcile(ctx, pending.attemptId, s), { code: 'invalid' });
  assert.deepEqual((await store.read(ctx, checkpoint, 100, s)).items, []);
  store.load = load;
  const settled = await worker.reconcile(ctx, pending.attemptId, s);
  assert.equal(settled.paymentState, 'captured');
  assert.equal(submits, 1);
});

for (const kind of ['capture', 'void'] as const) {
  test(`authorization expiry remains retryable across a pending ${kind} and its decline`, async () => {
    const { clock, store, provider, service } = setup();
    const approval = await service.execute(c('authorize', 0), auth, s);
    const expiryLookup = Promise.withResolvers<void>();
    const releaseLookup = Promise.withResolvers<void>();
    const submitted = Promise.withResolvers<void>();
    const decline = Promise.withResolvers<void>();
    const adapter: PaymentProvider = {
      retentionMs: provider.retentionMs,
      lookup: async (input, signal) => {
        const reply = await provider.lookup(input, signal);
        if (input.kind !== 'authorize') return reply;
        expiryLookup.resolve();
        await releaseLookup.promise;
        assert.equal(reply.status, 'succeeded');
        return { ...input, kind: 'authorize', status: 'expired', externalId: reply.externalId };
      },
      submit: async (input, signal) => {
        assert.equal(input.kind, kind);
        submitted.resolve();
        await decline.promise;
        const { vaultId: _, submitBefore: __, ...lookup } = input;
        await provider.lookup(lookup, signal);
        return { ...lookup, status: 'declined' };
      },
    };
    await using worker = new PaymentService(store, adapter, clock);
    const expiry = worker.observeExpiry(ctx, approval.attemptId, s);
    await expiryLookup.promise;
    const operation = worker.execute(
      c(kind, approval.paymentVersion),
      { kind, paymentId: 'order' },
      s,
    );
    await submitted.promise;
    try {
      releaseLookup.resolve();
      assert.deepEqual(await expiry, {
        status: 'inconclusive',
        reason: 'busy',
        payment: await worker.load(ctx, 'order', s),
      });
      const busy = await worker.observeExpiry(ctx, approval.attemptId, s);
      assert.equal(busy.status === 'inconclusive' && busy.reason, 'busy');
      // Checkout resume must not be blocked: reconcile returns the recorded approval.
      assert.deepEqual(await worker.reconcile(ctx, approval.attemptId, s), approval);
    } finally {
      decline.resolve();
      await operation;
    }
    assert.equal((await worker.load(ctx, 'order', s))?.state, 'authorized');
    await using restarted = new PaymentService(store, adapter, clock);
    assert.equal((await restarted.observeExpiry(ctx, approval.attemptId, s)).status, 'expired');
    assert.equal((await restarted.observeExpiry(ctx, approval.attemptId, s)).status, 'expired');
    assert.deepEqual(await restarted.reconcile(ctx, approval.attemptId, s), approval);
    assert.equal((await restarted.load(ctx, 'order', s))?.state, 'expired');
    const audit = await store.read(ctx, null, 50, s);
    assert.equal(
      audit.items.filter((event) => event.type === 'payment.authorization_expired').length,
      1,
    );
  });
}

test('a new authorization in a fund or settlement currency is refused before any effect', async () => {
  const { service } = setup();
  const clf = currency('CLF');
  await assert.rejects(
    service.execute(
      c('authorize', 0),
      {
        ...auth,
        amount: money(10n, clf),
        components: [{ id: 'line', units: 3, amount: money(10n, clf) }],
      },
      s,
    ),
    { code: 'currency' },
  );
  assert.equal(await service.load(ctx, 'order', s), null);
});
