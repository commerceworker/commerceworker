export { MemoryPaymentProcessor } from '../testing/memory-payment-processor.ts';

import { checkAbort, requireValid } from '@commerce-primitives/util';
import { expectRefusal } from '@commerce-primitives/util/testing';
import { lookupInput, outcome, type PaymentProvider, type ProcessorCommand } from './provider.ts';
export async function testPaymentProvider(
  create: () => PaymentProvider,
  signal: AbortSignal,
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
  await checkDeadline(cmd);
  const [a, b] = await Promise.all([p.submit(cmd, signal), p.submit(cmd, signal)]);
  requireValid(a.status === 'succeeded' && a.externalId === b.externalId && a.externalId);
  await expectRefusal((s) => p.submit({ ...cmd, vaultId: 'vm_other' }, s), signal);
  requireValid((await p.lookup(lookupInput(cmd), signal)).externalId === a.externalId);
  requireValid(
    (await p.lookup({ ...lookupInput(cmd), account: 'other' }, signal)).status === 'missing',
  );
  const capture: ProcessorCommand = {
    ...cmd,
    kind: 'capture',
    attemptId: 'cap',
    parent: a.externalId,
    vaultId: null,
  };
  await checkDeadline(capture);
  await checkDeadline({ ...capture, kind: 'void' });
  const charged = await p.submit(capture, signal);
  requireValid(charged.status === 'succeeded' && charged.externalId);
  requireValid(
    (await p.submit({ ...capture, kind: 'void', attemptId: 'void' }, signal)).status === 'declined',
  );
  const refund: ProcessorCommand = {
    ...capture,
    kind: 'refund',
    attemptId: 'r1',
    parent: charged.externalId,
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
  for (const [i, request] of requests.entries()) {
    const original = results[i]!;
    const replay = outcome(await p.submit(request, signal), request);
    const observed = outcome(await p.lookup(lookupInput(request), signal), request);
    for (const reply of [replay, observed])
      requireValid(reply.status === original.status && reply.externalId === original.externalId);
  }
  const remainder = { ...refund, attemptId: 'r3', amount: { currency: 'USD', minor: '5' } };
  requireValid(outcome(await p.submit(remainder, signal), remainder).status === 'succeeded');
  const excess = { ...refund, attemptId: 'r4', amount: { currency: 'USD', minor: '1' } };
  requireValid(outcome(await p.submit(excess, signal), excess).status === 'declined');
  await expectRefusal((s) => p.lookup(lookupInput(cmd), s), AbortSignal.abort());
}
