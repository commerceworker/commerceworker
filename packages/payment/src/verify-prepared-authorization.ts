import {
  type Command,
  checkedCommand,
  commandDigest,
  encodeCanonicalJson,
  type Prepared,
} from '@commerce-primitives/events';
import { boundedList, checkAbort, natural, requireValid } from '@commerce-primitives/util';
import { decodeAttempt } from './attempt.ts';
import { normalize, type PaymentAction, type PaymentResult } from './model.ts';
import { paymentAttemptId } from './payment-service.ts';

export async function verifyPreparedAuthorization(
  input: Command,
  action: Extract<PaymentAction, { kind: 'authorize' }>,
  prepared: Prepared<PaymentResult>,
  deadline: number,
  signal: AbortSignal,
  maxComponents = 200,
): Promise<void> {
  checkAbort(signal);
  const command = checkedCommand(input);
  const expected = normalize(action, command.ctx.tenant, maxComponents);
  requireValid(command.expected === 0 && expected.kind === 'authorize');
  natural(deadline);
  const { change, result } = prepared;
  const tenant = command.ctx.tenant;
  requireValid(change.tenant === tenant);
  const attemptId = await paymentAttemptId(command, expected.paymentId, signal);
  const limits = { items: maxComponents * 12 + 100 };
  const inputDigest = await commandDigest({ expected: 0, action: expected }, signal, limits);
  const writes = boundedList(change.writes, 512);
  const guards = boundedList(change.guards, 512);
  function initialWrite(kind: string, id: string) {
    const write = writes.find((w) => w.key.kind === kind && w.key.id === id);
    requireValid(
      write &&
        write.schemaVersion === 1 &&
        guards.some((g) => g.key.kind === kind && g.key.id === id && g.expected === 0),
    );
    return write.value;
  }
  const payment = initialWrite('payment', expected.paymentId);
  const attempt = decodeAttempt(initialWrite('payment_attempt', attemptId), maxComponents);
  const expectedPayment = {
    id: expected.paymentId,
    tenant,
    account: expected.account,
    version: 1,
    state: 'authorizing',
    amount: expected.amount,
    active: attemptId,
    authorization: null,
    capture: null,
    components: expected.components,
  };
  requireValid(
    encodeCanonicalJson(payment, limits) === encodeCanonicalJson(expectedPayment, limits),
  );
  const expectedResult = encodeCanonicalJson({
    paymentId: expected.paymentId,
    attemptId,
    kind: 'authorize',
    status: 'pending',
    paymentState: 'authorizing',
    paymentVersion: 1,
    amount: expected.amount,
    refundId: null,
  });
  requireValid(
    encodeCanonicalJson(result) === expectedResult &&
      encodeCanonicalJson(attempt.result) === expectedResult &&
      attempt.lookup.tenant === tenant &&
      attempt.lookup.account === expected.account &&
      attempt.vaultId === expected.vaultId &&
      attempt.inputDigest === inputDigest &&
      attempt.submitBefore <= deadline &&
      attempt.missingUntil !== undefined &&
      change.validUntil !== undefined &&
      natural(change.validUntil) <= attempt.submitBefore &&
      boundedList(change.due, 512).some(
        (entry) =>
          entry.queue === 'payment_recovery' &&
          entry.key.kind === 'payment_attempt' &&
          entry.key.id === attemptId &&
          entry.dueAt !== null &&
          natural(entry.dueAt) <= attempt.submitBefore,
      ),
  );
}
