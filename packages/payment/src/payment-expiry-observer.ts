import { commandDigest, VersionConflictError, writeEntity } from '@commerceworker/events';
import { type Context, checkAbort, natural, requireValid } from '@commerceworker/util';
import type { Attempt } from './attempt.ts';
import { decidePayment, type Payment } from './model.ts';
import { key, type PaymentRecords } from './payment-records.ts';
import { outcome, type PaymentProvider, type ProcessorOutcome } from './provider.ts';

/** What a lookup said about a previously approved authorization. */
export type ExpiryObservation =
  | Readonly<{ status: 'expired'; payment: Payment }>
  | Readonly<{ status: 'closed'; payment: Payment }>
  | Readonly<{ status: 'active'; payment: Payment }>
  | Readonly<{
      status: 'inconclusive';
      reason: 'pending' | 'unknown' | 'busy' | 'mismatch';
      payment: Payment;
    }>
  | Readonly<{ status: 'contradicted'; reason: 'missing' | 'declined'; payment: Payment }>;

function closed(p: Payment): ExpiryObservation | null {
  if (p.state === 'expired') return { status: 'expired', payment: p };
  if (p.state === 'captured' || p.state === 'voided') return { status: 'closed', payment: p };
  if (p.state === 'capturing' || p.state === 'voiding')
    return { status: 'inconclusive', reason: 'busy', payment: p };
  return null;
}

/**
 * Looks up an approved authorization and records a confirmed expiry bound to the original
 * approval. Any other answer, a provider failure or a concurrent capture or void leaves state
 * unchanged and is reported, never thrown.
 */
export class PaymentExpiryObserver {
  #records: PaymentRecords;
  #processor: Pick<PaymentProvider, 'lookup'>;
  constructor(records: PaymentRecords, processor: Pick<PaymentProvider, 'lookup'>) {
    if (typeof records?.commit !== 'function' || typeof processor?.lookup !== 'function')
      throw new TypeError('Invalid payment dependency');
    this.#records = records;
    this.#processor = processor;
  }
  /** `a` must be a succeeded authorization attempt. */
  async observe(ctx: Context, a: Attempt, s: AbortSignal): Promise<ExpiryObservation> {
    const lookup = a.lookup;
    const p = await this.#records.paymentForAttempt(ctx, lookup, s);
    const known = closed(p);
    if (known) return known;
    requireValid(p.state === 'authorized');
    let raw: ProcessorOutcome;
    try {
      raw = await this.#processor.lookup(lookup, s);
    } catch {
      checkAbort(s);
      return { status: 'inconclusive', reason: 'unknown', payment: p };
    }
    let reply: ProcessorOutcome;
    try {
      reply = outcome(raw, lookup);
    } catch {
      return { status: 'inconclusive', reason: 'mismatch', payment: p };
    }
    switch (reply.status) {
      case 'pending':
      case 'unknown':
        return { status: 'inconclusive', reason: reply.status, payment: p };
      case 'missing':
      case 'declined':
        return { status: 'contradicted', reason: reply.status, payment: p };
      case 'challenge':
        return { status: 'inconclusive', reason: 'mismatch', payment: p };
      case 'succeeded':
        return reply.externalId === p.authorization
          ? { status: 'active', payment: p }
          : { status: 'inconclusive', reason: 'mismatch', payment: p };
    }
    if (reply.externalId !== p.authorization)
      return { status: 'inconclusive', reason: 'mismatch', payment: p };
    const next: Payment = {
      ...p,
      state: decidePayment(p.state, 'expired'),
      version: natural(p.version + 1),
    };
    const transition = writeEntity(
      ctx,
      key('payment', p.id),
      p.version,
      next,
      'payment.authorization_expired',
      { attemptId: lookup.attemptId },
    );
    try {
      await this.#records.commit(
        ctx,
        key('payment_attempt', lookup.attemptId),
        'expire',
        await commandDigest([lookup.attemptId, p.authorization], s),
        [transition],
        s,
      );
    } catch (error) {
      if (!(error instanceof VersionConflictError)) throw error;
      const current = await this.#records.paymentForAttempt(ctx, lookup, s);
      return closed(current) ?? { status: 'inconclusive', reason: 'busy', payment: current };
    }
    return { status: 'expired', payment: next };
  }
}
