import {
  type Command,
  type CommerceStore,
  checkedCommand,
  commandDigest,
  encodeCanonicalJson,
  IdempotencyConflictError,
  type Mutation,
  mergeMutations,
  type Prepared,
  runCommand,
  TimedStore,
  VersionConflictError,
  writeEntity,
} from '@commerceworker/events';
import {
  type Clock,
  CommerceError,
  type Context,
  checkAbort,
  context,
  fields,
  identifier,
  integer,
  natural,
  requireValid,
  TimedOperation,
} from '@commerceworker/util';
import { type Attempt, decodeResult, paymentAttemptId } from './attempt.ts';
import {
  type Action,
  componentCeiling,
  decidePayment,
  decideRefund,
  defaultComponentLimit,
  digestItems,
  minComponentBytes,
  normalize,
  type Payment,
  type PaymentAction,
  type PaymentResult,
  type PrivatePaymentResult,
  refundAllocation,
  storedComponentCeiling,
} from './model.ts';
import { type ExpiryObservation, PaymentExpiryObserver } from './payment-expiry-observer.ts';
import {
  key,
  PaymentRecords,
  recoveryQueue,
  refundKey,
  sameRefundLines,
} from './payment-records.ts';
import { PaymentRecoveryPolicy } from './payment-recovery-policy.ts';
import { PaymentReversal, type ReversalNames } from './payment-reversal.ts';
import { PaymentSettlement, type SettlementOutcome } from './payment-settlement.ts';
import {
  lookupInput,
  outcome,
  type PaymentProvider,
  type ProcessorOutcome,
  processorCommand,
} from './provider.ts';
import { ReconciliationRequiredError } from './reconciliation-required-error.ts';

export { paymentAttemptId };

export function paymentReversed(p: Payment): boolean {
  return (
    p.state === 'failed' ||
    p.state === 'expired' ||
    p.state === 'voided' ||
    (p.state === 'captured' && p.components.every((c) => c.returned === c.units))
  );
}

export interface PaymentLimits {
  /** Components admitted per payment. Default 909, at most 10000. */
  readonly components?: number;
  /** Largest stored payment or attempt row admitted, in canonical JSON bytes. Default 128 KiB. */
  readonly snapshotBytes?: number;
  readonly providerTimeoutMs?: number;
  readonly storeTimeoutMs?: number;
  readonly timeoutMs?: number;
  readonly concurrency?: number;
  readonly retryWindowMs?: number;
  readonly recoveryDelayMs?: number;
}
const limitKeys: readonly string[] = [
  'components',
  'snapshotBytes',
  'providerTimeoutMs',
  'storeTimeoutMs',
  'timeoutMs',
  'concurrency',
  'retryWindowMs',
  'recoveryDelayMs',
];
export interface PaymentOptions {
  /** Names of the caller's compensation records. Defaults to the order cancellation names. */
  readonly reversal?: Partial<ReversalNames>;
}
/** A merchant's decision for an attempt that automatic recovery cannot settle. */
export type ManualResolution =
  | Readonly<{ outcome: 'succeeded'; externalId: string }>
  | Readonly<{ outcome: 'failed' }>;

function actionItems(a: Action): number {
  return digestItems(
    Math.max(
      1,
      a.kind === 'authorize' ? a.components.length : a.kind === 'refund' ? a.lines.length : 1,
    ),
  );
}
function manualResolution(v: unknown): ManualResolution {
  fields(v, ['outcome', 'externalId']);
  if (v.outcome === 'succeeded')
    return { outcome: 'succeeded', externalId: identifier(v.externalId) };
  requireValid(v.outcome === 'failed' && v.externalId === undefined);
  return { outcome: 'failed' };
}

export class PaymentService {
  readonly maxComponents: number;
  readonly retentionMs: number;
  #store: TimedStore;
  #records: PaymentRecords;
  #processor: Pick<PaymentProvider, 'lookup' | 'submit'>;
  #snapshotBytes: number;
  #policy: PaymentRecoveryPolicy;
  #reversal: PaymentReversal;
  #expiry: PaymentExpiryObserver;
  #settlement: PaymentSettlement;
  #calls: TimedOperation<(s: AbortSignal) => Promise<ProcessorOutcome>, ProcessorOutcome>;
  constructor(
    store: CommerceStore,
    provider: PaymentProvider,
    clock: Clock,
    limits: PaymentLimits = {},
    options: PaymentOptions = {},
  ) {
    if (
      typeof provider?.lookup !== 'function' ||
      typeof provider.submit !== 'function' ||
      typeof clock?.now !== 'function'
    )
      throw new TypeError('Invalid payment dependency');
    if (limits === null || typeof limits !== 'object')
      throw new TypeError('Invalid payment limits');
    for (const name of Object.keys(limits))
      if (!limitKeys.includes(name)) throw new TypeError('Unknown payment limit');
    if (options === null || typeof options !== 'object') throw new TypeError('Invalid options');
    for (const name of Object.keys(options))
      if (name !== 'reversal') throw new TypeError('Unknown payment option');
    this.retentionMs = integer(provider.retentionMs);
    this.maxComponents = integer(limits.components ?? defaultComponentLimit, 1, componentCeiling);
    this.#snapshotBytes = integer(limits.snapshotBytes ?? 131072, 1024, 16777216);
    if (this.maxComponents * minComponentBytes + 1024 > this.#snapshotBytes)
      throw new RangeError('Component limit cannot fit the snapshot limit');
    this.#policy = new PaymentRecoveryPolicy(clock, {
      retentionMs: this.retentionMs,
      windowMs: limits.retryWindowMs ?? Math.min(86400000, this.retentionMs),
      delayMs: limits.recoveryDelayMs ?? 30000,
    });
    this.#store = new TimedStore(
      store,
      clock,
      limits.storeTimeoutMs,
      limits.concurrency,
      limits.timeoutMs,
    );
    this.#calls = new TimedOperation(
      { run: (call, s) => call(s) },
      clock,
      limits.providerTimeoutMs ?? 5000,
      limits.concurrency ?? 16,
    );
    this.#records = new PaymentRecords(this.#store);
    // Every processor call runs under the provider timeout and concurrency limit, on a copy.
    this.#processor = {
      lookup: (l, s) => this.#calls.run((sig) => provider.lookup(structuredClone(l), sig), s),
      submit: (c, s) => this.#calls.run((sig) => provider.submit(structuredClone(c), sig), s),
    };
    this.#expiry = new PaymentExpiryObserver(this.#records, this.#processor);
    this.#settlement = new PaymentSettlement(this.#records, this.#policy);
    this.#reversal = new PaymentReversal(
      {
        attempt: (ctx, attemptId, s) => this.#result(ctx, attemptId, s),
        reconcile: (ctx, attemptId, account, s) => this.#reconcile(ctx, attemptId, account, s),
        row: (ctx, k, s) => this.#records.load(ctx, k, s),
        start: (command, action, attemptId, extra, s) => {
          const c = checkedCommand(command);
          // Reversal actions come from a stored payment, so they use the stored-row ceiling.
          const a = normalize(action, c.ctx.tenant, storedComponentCeiling);
          return this.#executeAttempt(c, a, attemptId, s, extra);
        },
      },
      options.reversal,
    );
  }
  async load(input: Context, paymentId: string, signal: AbortSignal): Promise<Payment | null> {
    checkAbort(signal);
    const ctx = context(input),
      id = identifier(paymentId);
    return this.#store.withinDeadline((s) => this.#records.payment(ctx, id, s), signal);
  }
  async #result(ctx: Context, attemptId: string, s: AbortSignal): Promise<PaymentResult | null> {
    return (await this.#records.attempt(ctx, attemptId, s))?.value.result ?? null;
  }
  async attempt(
    input: Context,
    attemptId: string,
    signal: AbortSignal,
  ): Promise<PaymentResult | null> {
    checkAbort(signal);
    const ctx = context(input),
      id = identifier(attemptId);
    return this.#store.withinDeadline((s) => this.#result(ctx, id, s), signal);
  }
  async execute(
    input: Command,
    action: PaymentAction,
    signal: AbortSignal,
  ): Promise<PrivatePaymentResult> {
    checkAbort(signal);
    const c = checkedCommand(input),
      a = normalize(action, c.ctx.tenant, this.maxComponents);
    return this.#store.withinDeadline(
      async (s) => this.#executeAttempt(c, a, await paymentAttemptId(c, a.paymentId, s), s),
      signal,
    );
  }
  async #executeAttempt(
    c: Command,
    a: Action,
    attemptId: string,
    s: AbortSignal,
    extra: readonly Mutation[] = [],
  ): Promise<PrivatePaymentResult> {
    const digest = await commandDigest({ expected: c.expected, action: a }, s, {
      items: actionItems(a),
    });
    let record = await this.#records.attempt(c.ctx, attemptId, s);
    if (!record) {
      try {
        const prepared = await this.#begin(c, a, attemptId, digest, s, undefined, extra);
        await this.#records.commit(
          c.ctx,
          key('payment_attempt', attemptId),
          'start',
          digest,
          [prepared.change],
          s,
        );
      } catch (error) {
        checkAbort(s);
        record = await this.#records.attempt(c.ctx, attemptId, s);
        if (!record) throw error;
      }
      record ??= await this.#records.attempt(c.ctx, attemptId, s);
    }
    requireValid(record);
    if (record.value.inputDigest !== digest) throw new IdempotencyConflictError();
    requireValid(
      record.value.lookup.paymentId === a.paymentId && record.value.lookup.kind === a.kind,
    );
    if (a.kind === 'refund')
      requireValid(
        record.value.result.refundId === a.refundId && sameRefundLines(record.value.lines, a.lines),
      );
    return this.#drive(c.ctx, record.value, record.version, s);
  }
  async prepareAuthorization(
    input: Command,
    action: Extract<PaymentAction, { kind: 'authorize' }>,
    deadline: number,
    signal: AbortSignal,
  ): Promise<Prepared<PaymentResult>> {
    checkAbort(signal);
    const c = checkedCommand(input),
      a = normalize(action, c.ctx.tenant, this.maxComponents);
    requireValid(c.expected === 0 && a.kind === 'authorize');
    natural(deadline);
    return this.#store.withinDeadline(
      async (s) =>
        this.#begin(
          c,
          a,
          await paymentAttemptId(c, a.paymentId, s),
          await commandDigest({ expected: c.expected, action: a }, s, { items: actionItems(a) }),
          s,
          deadline,
        ),
      signal,
    );
  }
  async prepareStopAuthorization(
    input: Context,
    attemptId: string,
    signal: AbortSignal,
  ): Promise<Mutation | null> {
    checkAbort(signal);
    const ctx = context(input),
      id = identifier(attemptId);
    return this.#store.withinDeadline(async (s) => {
      const row = await this.#records.attempt(ctx, id, s);
      requireValid(row && row.value.lookup.kind === 'authorize');
      if (
        row.value.stopped ||
        row.value.result.status === 'succeeded' ||
        row.value.result.status === 'failed'
      )
        return null;
      return writeEntity(
        ctx,
        key('payment_attempt', id),
        row.version,
        { ...row.value, stopped: true, vaultId: null },
        'attempt.submission_stopped',
        {},
      );
    }, signal);
  }
  async #begin(
    c: Command,
    a: Action,
    attemptId: string,
    digest: string,
    s: AbortSignal,
    deadline?: number,
    extra: readonly Mutation[] = [],
  ): Promise<Prepared<PaymentResult>> {
    const ctx = c.ctx;
    const previous = await this.#records.payment(ctx, a.paymentId, s);
    if ((previous?.version ?? 0) !== c.expected) throw new VersionConflictError();
    const version = natural(c.expected + 1);
    let p: Payment;
    let refundId: string | null = null;
    let lines: Attempt['lines'] = [];
    let parent: string | null = null;
    const parts: Mutation[] = [];
    if (a.kind === 'authorize') {
      requireValid(!previous);
      p = {
        tenant: ctx.tenant,
        id: a.paymentId,
        account: a.account,
        state: 'authorizing',
        authorization: null,
        capture: null,
        active: attemptId,
        amount: a.amount,
        version,
        components: a.components,
      };
    } else {
      requireValid(previous);
      if (a.kind === 'refund') {
        requireValid(previous.state === 'captured');
        p = { ...previous, version };
        parent = p.capture;
        lines = a.lines;
        refundId = a.refundId;
      } else {
        p = {
          ...previous,
          version,
          state: decidePayment(previous.state, a.kind),
          active: attemptId,
        };
        parent = p.authorization;
      }
    }
    let amount = p.amount;
    if (refundId) {
      const allocated = refundAllocation(p, lines, 'reserve');
      amount = allocated.amount;
      p = { ...p, components: allocated.components };
      parts.push(
        writeEntity(
          ctx,
          refundKey(attemptId, refundId),
          0,
          {
            id: refundId,
            state: decideRefund('requested', 'reserve'),
            attemptId,
            paymentId: p.id,
            amount,
            lines,
          },
          'refund.pending',
          { paymentId: p.id, attemptId, amount },
        ),
      );
    }
    parts.push(...extra);
    const lookup = lookupInput({
      tenant: ctx.tenant,
      account: p.account,
      paymentId: p.id,
      attemptId,
      kind: a.kind,
      amount,
      parent,
    });
    const result: PaymentResult = {
      paymentId: p.id,
      attemptId,
      kind: a.kind,
      status: 'pending',
      paymentState: p.state,
      paymentVersion: p.version,
      amount,
      refundId,
    };
    const now = this.#policy.now();
    const attempt: Attempt = {
      lookup,
      inputDigest: digest,
      submitBefore: this.#policy.submitBefore(now, deadline),
      ...(deadline === undefined
        ? {}
        : { preparedAt: now, missingUntil: this.#policy.missingUntil(now) }),
      vaultId: a.kind === 'authorize' ? a.vaultId : null,
      lines,
      result,
    };
    // Admit only rows the store can hold, whatever the length of the component IDs.
    const rowLimits = { bytes: this.#snapshotBytes, items: digestItems(componentCeiling) };
    encodeCanonicalJson(p, rowLimits);
    encodeCanonicalJson(attempt, rowLimits);
    const target = key('payment_attempt', attemptId);
    parts.push(
      writeEntity(ctx, key('payment', p.id), c.expected, p, 'payment.operation_started', {
        attemptId,
        kind: a.kind,
        amount,
      }),
      {
        ...writeEntity(ctx, target, 0, attempt, 'attempt.created', {
          paymentId: p.id,
          kind: a.kind,
        }),
        due: [{ queue: recoveryQueue, key: target, dueAt: now }],
      },
    );
    const change = mergeMutations(ctx, parts);
    return {
      change: deadline === undefined ? change : { ...change, validUntil: attempt.submitBefore },
      result,
    };
  }
  /**
   * Advances an attempt from processor evidence and returns its recorded result. For an approved
   * authorization it also tries to observe expiry: only a confirmed expiry bound to the original
   * approval changes state. Any other lookup answer, a provider failure or a concurrent capture or
   * void leaves state unchanged and returns the recorded result; it never throws for those.
   */
  async reconcile(
    input: Context,
    attemptId: string,
    signal: AbortSignal,
    expectedAccount?: string,
  ): Promise<PrivatePaymentResult> {
    checkAbort(signal);
    const ctx = Object.freeze(context(input)),
      id = identifier(attemptId),
      account = expectedAccount === undefined ? undefined : identifier(expectedAccount);
    return this.#store.withinDeadline((s) => this.#reconcile(ctx, id, account, s), signal);
  }
  async #reconcile(
    ctx: Context,
    attemptId: string,
    account: string | undefined,
    s: AbortSignal,
  ): Promise<PrivatePaymentResult> {
    const r = await this.#records.attempt(ctx, attemptId, s);
    requireValid(r && (account === undefined || r.value.lookup.account === account));
    if (r.value.lookup.kind === 'authorize' && r.value.result.status === 'succeeded') {
      await this.#expiry.observe(ctx, r.value, s);
      return r.value.result;
    }
    return this.#drive(ctx, r.value, r.version, s);
  }
  /**
   * Looks up an approved authorization and records a confirmed expiry. Returns what the processor
   * said, so a notification worker can retry an inconclusive answer or escalate a contradiction.
   * Throws `invalid` unless the attempt is a succeeded authorization of the expected account.
   */
  async observeExpiry(
    input: Context,
    attemptId: string,
    signal: AbortSignal,
    expectedAccount?: string,
  ): Promise<ExpiryObservation> {
    checkAbort(signal);
    const ctx = Object.freeze(context(input)),
      id = identifier(attemptId),
      account = expectedAccount === undefined ? undefined : identifier(expectedAccount);
    return this.#store.withinDeadline(async (s) => {
      const r = await this.#records.attempt(ctx, id, s);
      requireValid(
        r &&
          (account === undefined || r.value.lookup.account === account) &&
          r.value.lookup.kind === 'authorize' &&
          r.value.result.status === 'succeeded',
      );
      return this.#expiry.observe(ctx, r.value, s);
    }, signal);
  }
  /** Confirms the processor still recognizes the authorization funding this payment. */
  async confirmAuthorization(
    input: Context,
    paymentId: string,
    signal: AbortSignal,
  ): Promise<Payment> {
    const ctx = context(input);
    return this.#store.withinDeadline(async (s) => {
      const p = await this.#records.payment(ctx, identifier(paymentId), s);
      requireValid(p?.state === 'authorized' && p.authorization);
      const claim = await this.#records.load(
        ctx,
        key(
          'processor_claim',
          await commandDigest([ctx.tenant, p.account, 'authorize', p.authorization], s),
        ),
        s,
      );
      requireValid(claim);
      const observed = await this.observeExpiry(
        ctx,
        identifier(claim.value.attemptId),
        s,
        p.account,
      );
      if (observed.status === 'inconclusive') throw new CommerceError('transient');
      requireValid(
        observed.status === 'active' &&
          observed.payment.id === p.id &&
          observed.payment.version === p.version,
      );
      return observed.payment;
    }, signal);
  }
  async #drive(
    ctx: Context,
    a: Attempt,
    version: number,
    s: AbortSignal,
  ): Promise<PrivatePaymentResult> {
    if (a.result.status === 'failed' || a.result.status === 'succeeded') return a.result;
    const original = a.lookup;
    await this.#records.paymentForAttempt(ctx, original, s);
    let reply: SettlementOutcome;
    let declinedFromAbsence = false;
    let park = false;
    if (original.kind === 'refund' && original.amount.minor === '0')
      reply = { ...original, kind: 'refund', status: 'succeeded' };
    else {
      const startedAt = this.#policy.now();
      try {
        reply = outcome(await this.#processor.lookup(original, s), original);
      } catch {
        checkAbort(s);
        reply = { ...original, status: 'unknown' };
      }
      if (reply.status === 'missing') {
        const decision = this.#policy.absence(a, startedAt, this.#policy.now());
        if (decision === 'declined') {
          declinedFromAbsence = true;
          reply = { ...original, status: 'declined' };
        } else if (decision === 'park') park = true;
        else if (decision === 'submit') {
          try {
            const payment = await this.#records.paymentForAttempt(ctx, original, s);
            if (original.kind === 'refund')
              await this.#records.reservedRefund(ctx, a, payment, 'succeeded', s);
            else {
              const state =
                original.kind === 'authorize'
                  ? 'authorizing'
                  : original.kind === 'capture'
                    ? 'capturing'
                    : 'voiding';
              requireValid(payment.active === original.attemptId && payment.state === state);
            }
          } catch (error) {
            checkAbort(s);
            const latest = await this.#records.attempt(ctx, original.attemptId, s);
            if (latest && latest.version !== version) return latest.value.result;
            throw error;
          }
          const latest = await this.#records.attempt(ctx, original.attemptId, s);
          requireValid(latest);
          if (latest.version !== version) return latest.value.result;
          if (this.#policy.now() < a.submitBefore) {
            const command = processorCommand({
              ...original,
              vaultId: a.vaultId,
              submitBefore: a.submitBefore,
            });
            try {
              reply = outcome(await this.#processor.submit(command, s), original);
            } catch {
              checkAbort(s);
              reply = { ...original, status: 'unknown' };
            }
          }
        }
      }
    }
    if (park) return this.#settlement.park(ctx, a, version, 'absence', s);
    for (let retry = 0; ; retry++) {
      try {
        return await this.#settlement.finish(ctx, a, version, reply, s);
      } catch (error) {
        if (error instanceof ReconciliationRequiredError) throw error;
        checkAbort(s);
        const latest = await this.#records.attempt(ctx, a.lookup.attemptId, s);
        if (latest && latest.version !== version) {
          const status = latest.value.result.status;
          const terminalReply =
            reply.status === 'succeeded' ||
            reply.status === 'declined' ||
            reply.status === 'expired';
          const canSettle =
            terminalReply &&
            (status === 'pending' || (status === 'requires_action' && !declinedFromAbsence));
          const canChallenge = reply.status === 'challenge' && status === 'pending';
          if (retry < 2 && (canSettle || canChallenge)) {
            a = latest.value;
            version = latest.version;
            continue;
          }
          return latest.value.result;
        }
        if (!(error instanceof VersionConflictError) || retry >= 2) throw error;
      }
    }
  }
  /**
   * Records a merchant's decision for an attempt that is still pending or awaiting action, such as
   * one parked on the `payment_reconciliation` queue. `command.expected` is the attempt version
   * the merchant reviewed, so a concurrent change fails with `conflict`. The commit settles the
   * payment exactly as a processor outcome would, releases a failed refund's reservation, clears
   * the due entries and adds an `attempt.manually_resolved` fact. Replays return the same result.
   */
  async resolve(
    input: Command,
    attemptId: string,
    decision: ManualResolution,
    signal: AbortSignal,
  ): Promise<PaymentResult> {
    checkAbort(signal);
    const c = checkedCommand(input),
      id = identifier(attemptId),
      d = manualResolution(decision);
    const target = key('payment_attempt', id);
    return this.#store.withinDeadline(
      (s) =>
        runCommand(
          this.#store,
          c,
          target,
          { attemptId: id, decision: d },
          async (active) => {
            const r = await this.#records.attempt(c.ctx, id, active);
            requireValid(r);
            if (r.version !== c.expected) throw new VersionConflictError();
            requireValid(
              r.value.result.status === 'pending' || r.value.result.status === 'requires_action',
            );
            const l = r.value.lookup;
            const reply: ProcessorOutcome =
              d.outcome === 'succeeded'
                ? { ...l, status: 'succeeded', externalId: d.externalId }
                : { ...l, status: 'declined' };
            const settled = await this.#settlement.settle(
              c.ctx,
              r.value,
              r.version,
              reply,
              active,
              true,
            );
            requireValid(settled.kind === 'commit');
            const audit: Mutation = {
              tenant: c.ctx.tenant,
              guards: [],
              writes: [],
              due: [],
              facts: [
                {
                  key: target,
                  type: 'attempt.manually_resolved',
                  schemaVersion: 1,
                  payload: { ...d, kind: l.kind },
                },
              ],
            };
            return {
              change: mergeMutations(c.ctx, [...settled.parts, audit]),
              result: settled.result,
            };
          },
          (result) => {
            const r = decodeResult(result);
            requireValid(r.attemptId === id);
            return r;
          },
          s,
          'payment_resolution',
        ),
      signal,
    );
  }
  /**
   * Advances compensation one step (finish the active operation, void, or refund the remainder)
   * and returns the current payment for the next recovery step.
   */
  async reverse(input: Context, paymentId: string, signal: AbortSignal): Promise<Payment> {
    checkAbort(signal);
    const ctx = Object.freeze(context(input)),
      id = identifier(paymentId);
    return this.#store.withinDeadline(async (s) => {
      const p = await this.#records.payment(ctx, id, s);
      requireValid(p);
      if (paymentReversed(p)) return p;
      await this.#reversal.advance(ctx, p, s);
      const result = await this.#records.payment(ctx, id, s);
      requireValid(result);
      return result;
    }, signal);
  }
  async close(signal?: AbortSignal): Promise<void> {
    await Promise.all([this.#calls.close(signal), this.#store.close(signal)]);
  }
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}
