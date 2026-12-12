export { MemoryPaymentProcessor } from '../testing/memory-payment-processor.ts';

import { checkAbort, requireValid } from '@commerceworker/util';
import { expectRefusal } from '@commerceworker/util/testing';
import {
  lookupInput,
  outcome,
  type PaymentProvider,
  type ProcessorCommand,
  type ProcessorOutcome,
} from './provider.ts';

export interface PaymentProviderSuiteOptions {
  /** Creates a provider that answers every authorization with a challenge. */
  readonly challenge?: () => PaymentProvider;
}
const definitive: ReadonlySet<ProcessorOutcome['status']> = new Set([
  'succeeded',
  'declined',
  'expired',
]);

/**
 * Conformance suite for `PaymentProvider`. Checks deadline enforcement, deduplication of one
 * attempt ID, refusal of a changed request under the same attempt ID, tenant and account scoping,
 * cancellation, stable definitive outcomes, a concurrent capture/void race and refund limits.
 */
export async function testPaymentProvider(
  create: () => PaymentProvider,
  signal: AbortSignal,
  options: PaymentProviderSuiteOptions = {},
): Promise<void> {
  checkAbort(signal);
  const p = create();
  const cmd: ProcessorCommand = {
    paymentId: 'order',
    tenant: 'shop',
    account: 'merchant',
    attemptId: 'a',
    kind: 'authorize',
    amount: { currency: 'USD', minor: '11' },
    parent: null,
    vaultId: 'vm_fixture',
    submitBefore: Number.MAX_SAFE_INTEGER,
  };
  // Zero is at or before any supported clock, including a ManualClock at epoch.
  async function checkDeadline(input: ProcessorCommand): Promise<void> {
    const expired = { ...input, attemptId: `late_${input.kind}`, submitBefore: 0 };
    const lookup = lookupInput(expired);
    const result = await p.submit(expired, signal).catch(() => null);
    checkAbort(signal);
    if (result !== null) {
      const reply = outcome(result, lookup);
      requireValid(
        reply.status === 'declined' || reply.status === 'missing' || reply.status === 'expired',
      );
    }
    const observed = outcome(await p.lookup(lookup, signal), lookup);
    requireValid(
      observed.status === 'missing' ||
        observed.status === 'declined' ||
        observed.status === 'expired',
    );
  }
  // A definitive outcome never changes on replay or lookup.
  async function checkStable(input: ProcessorCommand, original: ProcessorOutcome): Promise<void> {
    if (!definitive.has(original.status)) return;
    const replay = outcome(await p.submit(input, signal), input);
    const observed = outcome(await p.lookup(lookupInput(input), signal), input);
    for (const reply of [replay, observed])
      requireValid(reply.status === original.status && reply.externalId === original.externalId);
  }
  // Never received: the lookup must say so definitively.
  requireValid(outcome(await p.lookup(lookupInput(cmd), signal), cmd).status === 'missing');
  await expectRefusal(
    (s) => p.submit({ ...cmd, attemptId: 'cancelled' }, s),
    AbortSignal.abort(),
    'aborted',
  );
  const cancelled = { ...cmd, attemptId: 'cancelled' };
  requireValid(
    outcome(await p.lookup(lookupInput(cancelled), signal), cancelled).status === 'missing',
  );
  await checkDeadline(cmd);
  const [a, b] = await Promise.all([p.submit(cmd, signal), p.submit(cmd, signal)]);
  requireValid(a.status === 'succeeded' && a.externalId === b.externalId && a.externalId);
  await checkStable(cmd, outcome(a, cmd));
  await expectRefusal((s) => p.submit({ ...cmd, vaultId: 'vm_other' }, s), signal, 'idempotency');
  await expectRefusal(
    (s) => p.submit({ ...cmd, amount: { currency: 'USD', minor: '12' } }, s),
    signal,
    'idempotency',
  );
  requireValid((await p.lookup(lookupInput(cmd), signal)).externalId === a.externalId);
  // Scoped by tenant and account: the same attempt ID elsewhere is a different attempt.
  requireValid(
    (await p.lookup({ ...lookupInput(cmd), account: 'other' }, signal)).status === 'missing',
  );
  requireValid(
    (await p.lookup({ ...lookupInput(cmd), tenant: 'elsewhere' }, signal)).status === 'missing',
  );
  const foreign = { ...cmd, tenant: 'elsewhere' };
  const other = outcome(await p.submit(foreign, signal), foreign);
  requireValid(other.status === 'succeeded' && other.externalId !== a.externalId);
  const capture: ProcessorCommand = {
    ...cmd,
    kind: 'capture',
    attemptId: 'cap',
    parent: a.externalId,
    vaultId: null,
  };
  await checkDeadline(capture);
  await checkDeadline({ ...capture, kind: 'void' });
  // Capture and void race on one authorization: exactly one succeeds.
  const voiding = { ...capture, kind: 'void' as const, attemptId: 'void' };
  const [charged, voided] = await Promise.all([
    p.submit(capture, signal).then((r) => outcome(r, capture)),
    p.submit(voiding, signal).then((r) => outcome(r, voiding)),
  ]);
  requireValid(
    [charged, voided].filter((r) => r.status === 'succeeded').length === 1 &&
      [charged, voided].filter((r) => r.status === 'declined').length === 1,
  );
  await checkStable(capture, charged);
  await checkStable(voiding, voided);
  await expectRefusal(
    (s) => p.submit({ ...capture, parent: other.externalId! }, s),
    signal,
    'idempotency',
  );
  // Refund checks run on their own captured authorization, so they never depend on which side
  // of the capture/void race won.
  const refundable = { ...cmd, attemptId: 'refundable' };
  const authorized = outcome(await p.submit(refundable, signal), refundable);
  requireValid(authorized.status === 'succeeded' && authorized.externalId);
  const settle = { ...capture, attemptId: 'refundable_cap', parent: authorized.externalId };
  const captured = outcome(await p.submit(settle, signal), settle);
  requireValid(captured.status === 'succeeded' && captured.externalId);
  {
    const refund: ProcessorCommand = {
      ...capture,
      kind: 'refund',
      attemptId: 'r1',
      parent: captured.externalId,
      amount: { currency: 'USD', minor: '6' },
    };
    await checkDeadline(refund);
    const competing = { ...refund, attemptId: 'r2' };
    const requests = [refund, competing];
    const results = await Promise.all(
      requests.map(async (request) => outcome(await p.submit(request, signal), request)),
    );
    requireValid(
      results.filter((r) => r.status === 'succeeded').length === 1 &&
        results.filter((r) => r.status === 'declined').length === 1,
    );
    for (const [i, request] of requests.entries()) await checkStable(request, results[i]!);
    const remainder = { ...refund, attemptId: 'r3', amount: { currency: 'USD', minor: '5' } };
    requireValid(outcome(await p.submit(remainder, signal), remainder).status === 'succeeded');
    const excess = { ...refund, attemptId: 'r4', amount: { currency: 'USD', minor: '1' } };
    requireValid(outcome(await p.submit(excess, signal), excess).status === 'declined');
  }
  await expectRefusal((s) => p.lookup(lookupInput(cmd), s), AbortSignal.abort(), 'aborted');
  if (options.challenge) {
    const c = options.challenge();
    const challenged = { ...cmd, attemptId: 'challenged' };
    const first = outcome(await c.submit(challenged, signal), challenged);
    requireValid(first.status === 'challenge' && typeof first.challengeRef === 'string');
    for (const reply of [
      outcome(await c.submit(challenged, signal), challenged),
      outcome(await c.lookup(lookupInput(challenged), signal), challenged),
    ])
      requireValid(reply.status === 'challenge' && reply.challengeRef === first.challengeRef);
  }
}
