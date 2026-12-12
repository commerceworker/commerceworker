import {
  type Command,
  checkedVersion,
  type EntityKey,
  type Mutation,
  mergeMutations,
  type Snapshot,
  type TimedStore,
} from '@commerceworker/events';
import { type Context, checkAbort, identifier, requireValid } from '@commerceworker/util';
import { type Attempt, decodeAttempt } from './attempt.ts';
import {
  decodePayment,
  decodeRefund,
  type Payment,
  type PaymentResult,
  type RefundLine,
  refundAllocation,
  storedComponentCeiling,
} from './model.ts';
import { PaymentReversal } from './payment-reversal.ts';

export const recoveryQueue = 'payment_recovery';
export const reconciliationQueue = 'payment_reconciliation';
export const key = (kind: string, id: string): EntityKey => ({ kind, id: identifier(id) });
export function refundKey(attemptId: string, refundId: string): EntityKey {
  return key(PaymentReversal.isReversal(attemptId) ? 'reversal_refund' : 'refund', refundId);
}
export function sameRefundLines(
  left: readonly RefundLine[],
  right: readonly RefundLine[],
): boolean {
  return (
    left.length === right.length &&
    left.every(
      (line, i) => line.component === right[i]!.component && line.units === right[i]!.units,
    )
  );
}

/**
 * Reads and validates stored payments and attempts, and commits payment steps. It holds no state
 * beyond the store it was given.
 */
export class PaymentRecords {
  #store: TimedStore;
  constructor(store: TimedStore) {
    if (typeof store?.load !== 'function' || typeof store.commit !== 'function')
      throw new TypeError('Invalid payment dependency');
    this.#store = store;
  }
  async load(ctx: Context, k: EntityKey, s: AbortSignal): Promise<Snapshot | null> {
    const r = await this.#store.load(ctx, k, s);
    checkAbort(s);
    checkedVersion(r, k);
    return r;
  }
  async payment(ctx: Context, paymentId: string, s: AbortSignal): Promise<Payment | null> {
    const k = key('payment', paymentId);
    const r = await this.load(ctx, k, s);
    if (!r) return null;
    const p = decodePayment(r.value, storedComponentCeiling);
    requireValid(p.tenant === ctx.tenant && p.id === k.id && p.version === r.version);
    return p;
  }
  async attempt(
    ctx: Context,
    attemptId: string,
    s: AbortSignal,
  ): Promise<{ value: Attempt; version: number } | null> {
    const row = await this.load(ctx, key('payment_attempt', attemptId), s);
    if (!row) return null;
    const value = decodeAttempt(row.value, storedComponentCeiling);
    requireValid(value.lookup.tenant === ctx.tenant && value.lookup.attemptId === attemptId);
    return { value, version: row.version };
  }
  /** The recorded result of an attempt that must exist. */
  async latest(ctx: Context, attemptId: string, s: AbortSignal): Promise<PaymentResult> {
    const persisted = await this.attempt(ctx, attemptId, s);
    requireValid(persisted);
    return persisted.value.result;
  }
  /** Loads the payment an attempt operates on and checks that the attempt still matches it. */
  async paymentForAttempt(
    ctx: Context,
    lookup: Attempt['lookup'],
    s: AbortSignal,
  ): Promise<Payment> {
    const payment = await this.payment(ctx, lookup.paymentId, s);
    requireValid(
      payment &&
        payment.account === lookup.account &&
        payment.amount.currency === lookup.amount.currency,
    );
    if (lookup.kind === 'refund') {
      requireValid(
        payment.capture === lookup.parent &&
          BigInt(lookup.amount.minor) <= BigInt(payment.amount.minor),
      );
    } else {
      requireValid(payment.amount.minor === lookup.amount.minor);
      if (lookup.kind !== 'authorize') requireValid(payment.authorization === lookup.parent);
    }
    return payment;
  }
  async reservedRefund(
    ctx: Context,
    a: Attempt,
    p: Payment,
    fact: 'succeeded' | 'declined',
    s: AbortSignal,
  ): Promise<{
    targetRefund: EntityKey;
    row: Snapshot;
    allocations: ReturnType<typeof refundAllocation>;
  }> {
    const l = a.lookup;
    requireValid(p.state === 'captured' && a.result.refundId);
    const targetRefund = refundKey(l.attemptId, a.result.refundId);
    const row = await this.load(ctx, targetRefund, s);
    requireValid(row);
    const refund = decodeRefund(row.value, storedComponentCeiling);
    requireValid(
      refund.state === 'pending' &&
        refund.attemptId === l.attemptId &&
        refund.id === a.result.refundId &&
        refund.paymentId === p.id &&
        refund.amount.currency === l.amount.currency &&
        refund.amount.minor === l.amount.minor &&
        sameRefundLines(refund.lines, a.lines),
    );
    const allocations = refundAllocation(p, a.lines, fact);
    requireValid(allocations.amount.minor === l.amount.minor);
    return { targetRefund, row, allocations };
  }
  /** Commits one idempotent step of an attempt, keyed by the attempt and the step name. */
  async commit(
    ctx: Context,
    target: EntityKey,
    step: string,
    digest: string,
    parts: readonly Mutation[],
    s: AbortSignal,
  ): Promise<void> {
    const { tenant, ...batch } = mergeMutations(ctx, parts);
    requireValid(tenant === ctx.tenant);
    await this.#store.commit(
      ctx,
      {
        ...batch,
        digest,
        operation: { namespace: 'payment_step', target, key: identifier(step) as Command['key'] },
        result: { attemptId: target.id },
      },
      s,
    );
  }
}
