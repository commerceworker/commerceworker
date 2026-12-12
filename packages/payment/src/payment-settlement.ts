import {
  commandDigest,
  type Mutation,
  VersionConflictError,
  writeEntity,
} from '@commerceworker/events';
import { type Context, fields, natural, requireValid } from '@commerceworker/util';
import type { Attempt, ParkReason } from './attempt.ts';
import {
  decidePayment,
  decideRefund,
  decodeRefund,
  type PaymentResult,
  type PrivatePaymentResult,
  refundAllocation,
  storedComponentCeiling,
} from './model.ts';
import {
  key,
  type PaymentRecords,
  reconciliationQueue,
  recoveryQueue,
  refundKey,
  sameRefundLines,
} from './payment-records.ts';
import type { PaymentRecoveryPolicy } from './payment-recovery-policy.ts';
import type { ProcessorOutcome } from './provider.ts';
import { ReconciliationRequiredError } from './reconciliation-required-error.ts';

/** How a processor outcome applies to an attempt. */
export type Settlement =
  | Readonly<{ kind: 'latest'; result: PaymentResult }>
  | Readonly<{ kind: 'collision' }>
  | Readonly<{ kind: 'commit'; parts: readonly Mutation[]; result: PaymentResult }>;

/**
 * Applies processor outcomes to an attempt, its payment and any refund, claims the processor
 * operation for the attempt, and parks attempts that automatic recovery cannot settle.
 */
export class PaymentSettlement {
  #records: PaymentRecords;
  #policy: PaymentRecoveryPolicy;
  constructor(records: PaymentRecords, policy: PaymentRecoveryPolicy) {
    if (typeof records?.commit !== 'function' || typeof policy?.nextDue !== 'function')
      throw new TypeError('Invalid payment dependency');
    this.#records = records;
    this.#policy = policy;
  }
  /** Commits a processor outcome for the attempt at `version` and returns the new result. */
  async finish(
    ctx: Context,
    a: Attempt,
    version: number,
    reply: ProcessorOutcome,
    s: AbortSignal,
  ): Promise<PrivatePaymentResult> {
    const settlement = await this.settle(ctx, a, version, reply, s, false);
    if (settlement.kind === 'latest') return settlement.result;
    if (settlement.kind === 'collision') {
      // Another attempt already holds this processor operation. Polling cannot fix that.
      const latest = await this.park(ctx, a, version, 'claim_collision', s);
      // A concurrent worker may have settled the attempt first; report that outcome instead.
      if (latest.status === 'succeeded' || latest.status === 'failed') return latest;
      throw new ReconciliationRequiredError();
    }
    await this.#records.commit(
      ctx,
      key('payment_attempt', a.lookup.attemptId),
      `observe_${version}`,
      await commandDigest(
        [version, reply.status, reply.externalId ?? null, settlement.result.paymentVersion],
        s,
      ),
      settlement.parts,
      s,
    );
    const result = settlement.result;
    return reply.status === 'challenge' ? { ...result, challengeRef: reply.challengeRef! } : result;
  }
  /** Stops polling an attempt and queues it for merchant reconciliation, recording why. */
  async park(
    ctx: Context,
    a: Attempt,
    version: number,
    reason: ParkReason,
    s: AbortSignal,
  ): Promise<PaymentResult> {
    if (a.parked) return a.result;
    const target = key('payment_attempt', a.lookup.attemptId);
    try {
      await this.#records.commit(
        ctx,
        target,
        `park_${version}`,
        await commandDigest([version, reason], s),
        [
          {
            ...writeEntity(
              ctx,
              target,
              version,
              { ...a, parked: reason, vaultId: null },
              'attempt.parked',
              { reason },
            ),
            due: [
              { queue: recoveryQueue, key: target, dueAt: null },
              { queue: reconciliationQueue, key: target, dueAt: this.#policy.now() },
            ],
          },
        ],
        s,
      );
    } catch (error) {
      if (!(error instanceof VersionConflictError)) throw error;
      return this.#records.latest(ctx, a.lookup.attemptId, s);
    }
    return a.result;
  }
  /**
   * Builds the writes that apply `reply` to the attempt at `version` without committing them. A
   * `manual` settlement comes from a merchant decision and must apply, so it never returns
   * `latest` or `collision`.
   */
  async settle(
    ctx: Context,
    a: Attempt,
    version: number,
    reply: ProcessorOutcome,
    s: AbortSignal,
    manual: boolean,
  ): Promise<Settlement> {
    const l = a.lookup,
      target = key('payment_attempt', l.attemptId);
    const terminal =
      reply.status === 'succeeded' || reply.status === 'declined' || reply.status === 'expired';
    const status = terminal
      ? reply.status === 'succeeded'
        ? 'succeeded'
        : 'failed'
      : reply.status === 'challenge'
        ? 'requires_action'
        : a.result.status;
    // Compare the attempt version even when another refund has advanced the payment version.
    const p = await this.#records.paymentForAttempt(ctx, l, s);
    const parts: Mutation[] = [];
    let next = p;
    if (terminal || status !== a.result.status) {
      if (l.kind === 'refund') {
        requireValid(p.state === 'captured' && a.result.refundId);
        const targetRefund = refundKey(l.attemptId, a.result.refundId);
        const row = await this.#records.load(ctx, targetRefund, s);
        requireValid(row);
        const refund = decodeRefund(row.value, storedComponentCeiling);
        requireValid(
          refund.attemptId === l.attemptId &&
            refund.state === 'pending' &&
            refund.id === a.result.refundId &&
            refund.paymentId === p.id &&
            refund.amount.currency === l.amount.currency &&
            refund.amount.minor === l.amount.minor &&
            sameRefundLines(refund.lines, a.lines),
        );
        const fact = status === 'succeeded' ? 'succeeded' : 'declined';
        const allocations = refundAllocation(p, a.lines, fact);
        requireValid(allocations.amount.minor === l.amount.minor);
        next = { ...p, version: natural(p.version + 1), components: allocations.components };
        const state = decideRefund('pending', fact);
        parts.push(
          writeEntity(
            ctx,
            targetRefund,
            row.version,
            {
              id: a.result.refundId,
              state,
              attemptId: l.attemptId,
              paymentId: p.id,
              lines: a.lines,
              amount: l.amount,
            },
            `refund.${state}`,
            { attemptId: l.attemptId, amount: l.amount },
          ),
        );
      } else {
        if (p.active !== l.attemptId) {
          requireValid(!manual);
          return { kind: 'latest', result: await this.#records.latest(ctx, l.attemptId, s) };
        }
        const state = decidePayment(
          p.state,
          reply.status === 'succeeded'
            ? 'succeeded'
            : reply.status === 'expired'
              ? l.kind === 'authorize'
                ? 'declined'
                : 'expired'
              : reply.status === 'challenge'
                ? 'challenge'
                : 'declined',
        );
        next = {
          ...p,
          state,
          version: natural(p.version + 1),
          active: terminal ? null : l.attemptId,
          authorization:
            state === 'authorized' && l.kind === 'authorize' ? reply.externalId! : p.authorization,
          capture: state === 'captured' ? reply.externalId! : p.capture,
        };
      }
      parts.push(
        writeEntity(ctx, key('payment', p.id), p.version, next, 'payment.operation_updated', {
          attemptId: l.attemptId,
          kind: l.kind,
          state: next.state,
          amount: l.amount,
        }),
      );
      if (reply.status === 'succeeded' && reply.externalId) {
        const claim = key(
          'processor_claim',
          await commandDigest([ctx.tenant, l.account, l.kind, reply.externalId], s),
        );
        const held = await this.#records.load(ctx, claim, s);
        if (held) {
          fields(held.value, ['attemptId']);
          if (held.value.attemptId !== l.attemptId) {
            requireValid(!manual);
            return { kind: 'collision' };
          }
        }
        parts.push(
          writeEntity(ctx, claim, 0, { attemptId: l.attemptId }, 'processor.claimed', {
            attemptId: l.attemptId,
          }),
        );
      }
    }
    const result: PaymentResult = {
      ...a.result,
      status,
      paymentState: next.state,
      paymentVersion: next.version,
    };
    const { parked, ...rest } = a;
    const value = terminal ? { ...rest, result, vaultId: null } : { ...a, result };
    const now = this.#policy.now();
    parts.push({
      ...writeEntity(
        ctx,
        target,
        version,
        value,
        terminal ? 'attempt.completed' : 'attempt.pending',
        { kind: l.kind, status },
      ),
      due: terminal
        ? [
            { queue: recoveryQueue, key: target, dueAt: null },
            ...(parked ? [{ queue: reconciliationQueue, key: target, dueAt: null }] : []),
          ]
        : parked
          ? []
          : [{ queue: recoveryQueue, key: target, dueAt: this.#policy.nextDue(now) }],
    });
    return { kind: 'commit', parts, result };
  }
}
