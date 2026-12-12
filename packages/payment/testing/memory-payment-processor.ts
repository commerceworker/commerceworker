import { commandDigest } from '@commerceworker/events';
import {
  CapacityError,
  type Clock,
  CommerceError,
  checkAbort,
  integer,
  natural,
  requireValid,
} from '@commerceworker/util';
import {
  type AttemptLookup,
  lookupInput,
  outcome,
  type PaymentProvider,
  type ProcessorCommand,
  type ProcessorOutcome,
  processorCommand,
} from '../src/provider.ts';

type AccountEntry = {
  readonly kind: 'authorization' | 'capture';
  readonly paymentId: string;
  readonly currency: string;
  readonly minor: bigint;
  state: 'authorized' | 'captured' | 'voided' | 'expired';
  refunded: bigint;
};
type Entry = { readonly digest: string; readonly at: number; outcome: ProcessorOutcome };
/**
 * In-memory processor for tests. Fixture controls (`confirm`, `expire`, `answerLookups`) are not
 * part of `PaymentProvider`. With `forgetAfterRetention`, a record older than `retentionMs` on the
 * clock is forgotten, so lookup reports `missing`.
 */
export class MemoryPaymentProcessor implements PaymentProvider {
  readonly retentionMs: number;
  #clock: Clock;
  #entries = new Map<string, Entry>();
  #funds = new Map<string, AccountEntry>();
  #limit: number;
  #tenantLimit: number;
  #counts = new Map<string, number>();
  #closed = false;
  #mode: 'approve' | 'decline' | 'challenge';
  #forget: boolean;
  #answers = new Map<string, 'pending' | 'unknown'>();
  constructor(
    clock: Clock,
    options: {
      readonly records?: number;
      readonly tenantRecords?: number;
      readonly retentionMs?: number;
      readonly authorization?: 'approve' | 'decline' | 'challenge';
      readonly forgetAfterRetention?: boolean;
    } = {},
  ) {
    if (typeof clock?.now !== 'function') throw new TypeError('Invalid clock');
    this.#clock = clock;
    this.#limit = integer(options.records ?? 10000);
    this.#tenantLimit = integer(options.tenantRecords ?? 2000);
    this.retentionMs = integer(options.retentionMs ?? 86400000);
    this.#mode = options.authorization ?? 'approve';
    if (!['approve', 'decline', 'challenge'].includes(this.#mode))
      throw new TypeError('Invalid authorization fixture');
    if (![undefined, true, false].includes(options.forgetAfterRetention))
      throw new TypeError('Invalid retention fixture');
    this.#forget = options.forgetAfterRetention === true;
  }
  #entry(k: string): Entry | undefined {
    const e = this.#entries.get(k);
    if (e && this.#forget && natural(this.#clock.now()) >= e.at + this.retentionMs) {
      this.#entries.delete(k);
      const tenant = k.slice(0, k.indexOf('/'));
      this.#counts.set(tenant, (this.#counts.get(tenant) ?? 1) - 1);
      return undefined;
    }
    return e;
  }
  #check(s: AbortSignal): void {
    checkAbort(s);
    if (this.#closed) throw new CommerceError('closed');
  }
  #key(l: AttemptLookup, id: string): string {
    return [l.tenant, l.account, id].join('/');
  }
  async lookup(input: AttemptLookup, s: AbortSignal): Promise<ProcessorOutcome> {
    this.#check(s);
    const l = lookupInput(input);
    const k = this.#key(l, l.attemptId);
    const answer = this.#answers.get(k);
    if (answer) return { ...l, status: answer };
    const e = this.#entry(k);
    return e ? outcome(e.outcome, l) : { ...l, status: 'missing' };
  }
  async submit(input: ProcessorCommand, s: AbortSignal): Promise<ProcessorOutcome> {
    this.#check(s);
    const cmd = processorCommand(input),
      l = lookupInput(cmd);
    const digest = await commandDigest(cmd, s);
    const externalId = await commandDigest([l.tenant, l.account, l.attemptId, l.kind], s);
    this.#check(s);
    const k = this.#key(l, l.attemptId);
    const old = this.#entry(k);
    if (old) {
      if (old.digest !== digest) throw new CommerceError('idempotency');
      return structuredClone(old.outcome);
    }
    requireValid(natural(this.#clock.now()) < cmd.submitBefore);
    const count = this.#counts.get(l.tenant) ?? 0;
    if (this.#entries.size >= this.#limit || count >= this.#tenantLimit) throw new CapacityError();
    let reply: ProcessorOutcome = { ...l, status: 'declined' };
    const minor = BigInt(l.amount.minor);
    requireValid(minor > 0n);
    if (l.kind === 'authorize') {
      if (this.#mode === 'challenge')
        reply = {
          ...l,
          kind: 'authorize',
          status: 'challenge',
          challengeRef: `action_${externalId}`,
        };
      if (this.#mode === 'approve') {
        reply = { ...l, status: 'succeeded', externalId };
        this.#funds.set(this.#key(l, externalId), {
          kind: 'authorization',
          paymentId: l.paymentId,
          currency: l.amount.currency,
          minor,
          state: 'authorized',
          refunded: 0n,
        });
      }
    } else {
      const f = this.#funds.get(this.#key(l, l.parent!));
      if (f && f.paymentId === l.paymentId && f.currency === l.amount.currency) {
        if (
          (l.kind === 'capture' || l.kind === 'void') &&
          f.state === 'authorized' &&
          f.minor === minor
        ) {
          f.state = l.kind === 'capture' ? 'captured' : 'voided';
          reply = { ...l, status: 'succeeded', externalId };
          if (l.kind === 'capture')
            this.#funds.set(this.#key(l, externalId), { ...f, kind: 'capture' });
        } else if (
          l.kind === 'refund' &&
          f.state === 'captured' &&
          minor <= f.minor - f.refunded &&
          f.kind === 'capture'
        ) {
          f.refunded += minor;
          reply = { ...l, status: 'succeeded', externalId };
        }
      }
    }
    this.#entries.set(k, { digest, at: natural(this.#clock.now()), outcome: reply });
    this.#counts.set(l.tenant, count + 1);
    return structuredClone(reply);
  }
  async confirm(input: AttemptLookup, approved: boolean, s: AbortSignal): Promise<void> {
    const l = lookupInput(input);
    const externalId = await commandDigest([l.tenant, l.account, l.attemptId, l.kind], s);
    this.#check(s);
    const e = this.#entry(this.#key(l, l.attemptId));
    requireValid(e && e.outcome.status === 'challenge');
    const original = lookupInput(outcome(e.outcome, l));
    if (approved) {
      this.#funds.set(this.#key(original, externalId), {
        kind: 'authorization',
        paymentId: original.paymentId,
        currency: original.amount.currency,
        minor: BigInt(original.amount.minor),
        refunded: 0n,
        state: 'authorized',
      });
      e.outcome = { ...original, status: 'succeeded', externalId };
    } else e.outcome = { ...original, status: 'declined' };
  }
  /** Fixture: the processor lets an unused authorization lapse. Later capture or void declines. */
  async expire(input: AttemptLookup, s: AbortSignal): Promise<void> {
    this.#check(s);
    const l = lookupInput(input);
    requireValid(l.kind === 'authorize');
    const e = this.#entry(this.#key(l, l.attemptId));
    requireValid(e && e.outcome.status === 'succeeded' && e.outcome.externalId);
    const f = this.#funds.get(this.#key(l, e.outcome.externalId));
    requireValid(f && f.state === 'authorized');
    f.state = 'expired';
    e.outcome = {
      ...lookupInput(e.outcome),
      kind: 'authorize',
      status: 'expired',
      externalId: e.outcome.externalId,
    };
  }
  /** Fixture: lookups for this attempt answer `pending` or `unknown` until reset with `null`. */
  answerLookups(input: AttemptLookup, answer: 'pending' | 'unknown' | null): void {
    const l = lookupInput(input);
    requireValid(answer === null || answer === 'pending' || answer === 'unknown');
    const k = this.#key(l, l.attemptId);
    if (answer === null) this.#answers.delete(k);
    else this.#answers.set(k, answer);
  }
  async close(s?: AbortSignal): Promise<void> {
    this.#closed = true;
    this.#entries.clear();
    this.#funds.clear();
    this.#counts.clear();
    this.#answers.clear();
    if (s) checkAbort(s);
  }
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}
