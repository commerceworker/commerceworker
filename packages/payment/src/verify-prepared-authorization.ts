import {
  type Command,
  checkedCommand,
  commandDigest,
  encodeCanonicalJson,
  type Prepared,
} from '@commerceworker/events';
import { boundedList, checkAbort, fields, natural, requireValid } from '@commerceworker/util';
import { decodeAttempt, paymentAttemptId } from './attempt.ts';
import {
  defaultComponentLimit,
  digestItems,
  normalize,
  type PaymentAction,
  type PaymentResult,
} from './model.ts';

function exactly<T>(list: readonly T[], length: number): readonly T[] {
  requireValid(Array.isArray(list) && list.length === length);
  return boundedList(list, length);
}
/**
 * Checks that a prepared authorization contains exactly what `PaymentService.prepareAuthorization`
 * produces for this command and action: two initial writes, their two guards, their two audit
 * facts and one recovery entry due by the submission deadline. Anything extra is rejected. When
 * `retentionMs` is given, the absence cutoff must also fall within provider retention of the
 * submission deadline. Throws `CommerceError('invalid')`.
 */
export async function verifyPreparedAuthorization(
  input: Command,
  action: Extract<PaymentAction, { kind: 'authorize' }>,
  prepared: Prepared<PaymentResult>,
  deadline: number,
  signal: AbortSignal,
  maxComponents: number = defaultComponentLimit,
  retentionMs?: number,
  verifiedAt?: number,
): Promise<void> {
  checkAbort(signal);
  const command = checkedCommand(input);
  const expected = normalize(action, command.ctx.tenant, maxComponents);
  requireValid(command.expected === 0 && expected.kind === 'authorize');
  natural(deadline);
  const retention = retentionMs === undefined ? undefined : natural(retentionMs, 1);
  fields(prepared, ['change', 'result']);
  const { change, result } = prepared;
  fields(change, ['tenant', 'guards', 'writes', 'facts', 'due', 'validUntil']);
  const tenant = command.ctx.tenant;
  requireValid(change.tenant === tenant);
  const attemptId = await paymentAttemptId(command, expected.paymentId, signal);
  const limits = { items: digestItems(maxComponents) };
  const inputDigest = await commandDigest({ expected: 0, action: expected }, signal, limits);
  checkAbort(signal);
  const writes = exactly(change.writes, 2);
  const guards = exactly(change.guards, 2);
  const facts = exactly(change.facts, 2);
  const due = exactly(change.due, 1);
  const initial = [
    { kind: 'payment', id: expected.paymentId, fact: 'payment.operation_started' },
    { kind: 'payment_attempt', id: attemptId, fact: 'attempt.created' },
  ];
  const values = initial.map(({ kind, id, fact }) => {
    const matches = (k: { kind: string; id: string }) => k.kind === kind && k.id === id;
    requireValid(
      guards.filter((g) => matches(g.key) && g.expected === 0).length === 1 &&
        facts.filter(
          (f) =>
            matches(f.key) &&
            f.type === fact &&
            f.schemaVersion === 1 &&
            encodeCanonicalJson(f.payload) ===
              encodeCanonicalJson(
                kind === 'payment'
                  ? { attemptId, kind: 'authorize', amount: expected.amount }
                  : { paymentId: expected.paymentId, kind: 'authorize' },
              ),
        ).length === 1,
    );
    const found = writes.filter((w) => matches(w.key) && w.schemaVersion === 1);
    requireValid(found.length === 1);
    return found[0]!.value;
  });
  const payment = values[0];
  const attempt = decodeAttempt(values[1], maxComponents);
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
  const entry = due[0]!;
  requireValid(
    encodeCanonicalJson(result) === expectedResult &&
      encodeCanonicalJson(attempt.result) === expectedResult &&
      attempt.lookup.tenant === tenant &&
      attempt.lookup.account === expected.account &&
      attempt.vaultId === expected.vaultId &&
      attempt.inputDigest === inputDigest &&
      attempt.stopped === undefined &&
      attempt.parked === undefined &&
      attempt.submitBefore <= deadline &&
      attempt.preparedAt === entry.dueAt &&
      attempt.missingUntil !== undefined &&
      (retention === undefined ||
        attempt.missingUntil - retention <=
          Math.min(
            natural(entry.dueAt),
            verifiedAt === undefined ? attempt.submitBefore : natural(verifiedAt),
          )) &&
      change.validUntil !== undefined &&
      natural(change.validUntil) <= attempt.submitBefore &&
      entry.queue === 'payment_recovery' &&
      entry.key.kind === 'payment_attempt' &&
      entry.key.id === attemptId &&
      entry.dueAt !== null &&
      natural(entry.dueAt) <= attempt.submitBefore,
  );
}
