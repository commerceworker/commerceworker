import { boundedList, fields, identifier, natural, requireValid } from '@commerce-primitives/util';
import {
  amount,
  methodRef,
  type PaymentResult,
  paymentState,
  type RefundLine,
  refundLines,
} from './model.ts';
import { type AttemptLookup, lookupInput } from './provider.ts';
export type Attempt = Readonly<{
  lookup: AttemptLookup;
  inputDigest: string;
  submitBefore: number;
  missingUntil?: number;
  stopped?: boolean;
  vaultId: string | null;
  lines: readonly RefundLine[];
  result: PaymentResult;
}>;
export function decodeAttempt(v: unknown, max: number): Attempt {
  fields(v, [
    'lookup',
    'inputDigest',
    'submitBefore',
    'missingUntil',
    'stopped',
    'vaultId',
    'lines',
    'result',
  ]);
  fields(v.lookup, ['tenant', 'account', 'paymentId', 'attemptId', 'kind', 'amount', 'parent']);
  const l = lookupInput(v.lookup as AttemptLookup);
  const r = v.result;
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
  requireValid(r.kind === l.kind && r.paymentId === l.paymentId && r.attemptId === l.attemptId);
  const status = r.status;
  requireValid(
    status === 'pending' ||
      status === 'requires_action' ||
      status === 'succeeded' ||
      status === 'failed',
  );
  const a = amount(r.amount);
  requireValid(a.minor === l.amount.minor && a.currency === l.amount.currency);
  const refundId = r.refundId === null ? null : identifier(r.refundId);
  requireValid((l.kind === 'refund') === (refundId !== null));
  requireValid(Array.isArray(v.lines));
  const lines = l.kind === 'refund' ? refundLines(v.lines, max) : boundedList(v.lines, 1);
  requireValid(l.kind === 'refund' || lines.length === 0);
  requireValid(typeof v.inputDigest === 'string' && /^[a-f0-9]{64}$/.test(v.inputDigest));
  const submitBefore = natural(v.submitBefore);
  requireValid(
    v.stopped === undefined || (v.stopped === true && l.kind === 'authorize' && v.vaultId === null),
  );
  return {
    lookup: l,
    ...(v.missingUntil === undefined
      ? {}
      : { missingUntil: natural(v.missingUntil, submitBefore) }),
    ...(v.stopped === undefined ? {} : { stopped: v.stopped === true }),
    submitBefore,
    vaultId: v.vaultId === null ? null : methodRef(v.vaultId),
    inputDigest: v.inputDigest,
    lines,
    result: {
      kind: l.kind,
      paymentId: l.paymentId,
      attemptId: l.attemptId,
      status,
      paymentVersion: natural(r.paymentVersion, 1),
      paymentState: paymentState(r.paymentState),
      amount: a,
      refundId,
    },
  };
}
