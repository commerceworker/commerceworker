import { type Command, checkedCommand, commandDigest } from '@commerceworker/events';
import { boundedList, fields, identifier, natural, requireValid } from '@commerceworker/util';
import {
  amount,
  methodRef,
  type PaymentResult,
  paymentState,
  type RefundLine,
  refundLines,
} from './model.ts';
import { type AttemptLookup, lookupInput } from './provider.ts';
/** Why automatic recovery stopped polling an attempt and handed it to merchant reconciliation. */
export type ParkReason = 'absence' | 'claim_collision';
export type Attempt = Readonly<{
  lookup: AttemptLookup;
  inputDigest: string;
  submitBefore: number;
  preparedAt?: number;
  missingUntil?: number;
  stopped?: boolean;
  parked?: ParkReason;
  vaultId: string | null;
  lines: readonly RefundLine[];
  result: PaymentResult;
}>;
export function paymentAttemptId(
  input: Command,
  paymentId: string,
  s: AbortSignal,
): Promise<string> {
  const c = checkedCommand(input);
  return commandDigest([c.ctx.tenant, identifier(paymentId), c.key], s);
}
/** Decodes a stored or replayed result. */
export function decodeResult(r: unknown): PaymentResult {
  fields(r, [
    'kind',
    'paymentId',
    'attemptId',
    'status',
    'paymentVersion',
    'paymentState',
    'amount',
    'refundId',
  ]);
  const kind = r.kind,
    status = r.status;
  requireValid(kind === 'authorize' || kind === 'capture' || kind === 'void' || kind === 'refund');
  requireValid(
    status === 'pending' ||
      status === 'requires_action' ||
      status === 'succeeded' ||
      status === 'failed',
  );
  const refundId = r.refundId === null ? null : identifier(r.refundId);
  requireValid((kind === 'refund') === (refundId !== null));
  return {
    kind,
    paymentId: identifier(r.paymentId),
    attemptId: identifier(r.attemptId),
    status,
    paymentVersion: natural(r.paymentVersion, 1),
    paymentState: paymentState(r.paymentState),
    amount: amount(r.amount),
    refundId,
  };
}
export function decodeAttempt(v: unknown, max: number): Attempt {
  fields(v, [
    'lookup',
    'inputDigest',
    'submitBefore',
    'preparedAt',
    'missingUntil',
    'stopped',
    'parked',
    'vaultId',
    'lines',
    'result',
  ]);
  fields(v.lookup, ['tenant', 'account', 'paymentId', 'attemptId', 'kind', 'amount', 'parent']);
  const l = lookupInput(v.lookup as AttemptLookup);
  const result = decodeResult(v.result);
  requireValid(
    result.kind === l.kind &&
      result.paymentId === l.paymentId &&
      result.attemptId === l.attemptId &&
      result.amount.minor === l.amount.minor &&
      result.amount.currency === l.amount.currency,
  );
  requireValid(Array.isArray(v.lines));
  const lines = l.kind === 'refund' ? refundLines(v.lines, max) : boundedList(v.lines, 1);
  requireValid(l.kind === 'refund' || lines.length === 0);
  requireValid(typeof v.inputDigest === 'string' && /^[a-f0-9]{64}$/.test(v.inputDigest));
  const submitBefore = natural(v.submitBefore);
  requireValid(
    v.stopped === undefined || (v.stopped === true && l.kind === 'authorize' && v.vaultId === null),
  );
  const parked = v.parked;
  requireValid(
    parked === undefined ||
      ((parked === 'absence' || parked === 'claim_collision') &&
        (result.status === 'pending' || result.status === 'requires_action')),
  );
  return {
    lookup: l,
    ...(v.preparedAt === undefined ? {} : { preparedAt: natural(v.preparedAt, 0, submitBefore) }),
    ...(v.missingUntil === undefined
      ? {}
      : { missingUntil: natural(v.missingUntil, submitBefore) }),
    ...(v.stopped === undefined ? {} : { stopped: true }),
    ...(parked === undefined ? {} : { parked }),
    submitBefore,
    vaultId: v.vaultId === null ? null : methodRef(v.vaultId),
    inputDigest: v.inputDigest,
    lines,
    result,
  };
}
