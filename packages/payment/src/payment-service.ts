import {
  type Command,
  type CommerceStore,
  checkedCommand,
  checkedVersion,
  commandDigest,
  type EntityKey,
  IdempotencyConflictError,
  type Mutation,
  mergeMutations,
  type Prepared,
  type Snapshot,
  TimedStore,
  VersionConflictError,
  writeEntity,
} from '@commerce-primitives/events';
import {
  type Clock,
  type Context,
  checkAbort,
  context,
  id,
  identifier,
  integer,
  natural,
  requireValid,
  TimedOperation,
} from '@commerce-primitives/util';
import { type Attempt, decodeAttempt } from './attempt.ts';
import {
  type Action,
  amount,
  decidePayment,
  decideRefund,
  decodePayment,
  normalize,
  type Payment,
  type PaymentAction,
  type PaymentResult,
  type PrivatePaymentResult,
  type RefundLine,
  refundAllocation,
  refundLines,
} from './model.ts';
import { lookupInput, outcome, type PaymentProvider, type ProcessorOutcome } from './provider.ts';

function sameRefundLines(left: readonly RefundLine[], right: readonly RefundLine[]): boolean {
  return (
    left.length === right.length &&
    left.every(
      (line, i) => line.component === right[i]!.component && line.units === right[i]!.units,
    )
  );
}
export function paymentReversed(p: Payment): boolean {
  return (
    p.state === 'failed' ||
    p.state === 'expired' ||
    p.state === 'voided' ||
    (p.state === 'captured' && p.components.every((c) => c.returned === c.units))
  );
}

export interface PaymentLimits {
  readonly components?: number;
  readonly providerTimeoutMs?: number;
  readonly storeTimeoutMs?: number;
  readonly timeoutMs?: number;
  readonly concurrency?: number;
  readonly retryWindowMs?: number;
  readonly recoveryDelayMs?: number;
}
const key = (kind: string, id: string): EntityKey => ({ kind, id: identifier(id) });
function refundKey(attemptId: string, refundId: string): EntityKey {
  return key(attemptId.startsWith('reversal_') ? 'reversal_refund' : 'refund', refundId);
}
export function paymentAttemptId(
  input: Command,
  paymentId: string,
  s: AbortSignal,
): Promise<string> {
  const c = checkedCommand(input);
  return commandDigest([c.ctx.tenant, identifier(paymentId), c.key], s);
}
export class PaymentService {
  #store: TimedStore;
  #provider: PaymentProvider;
  #clock: Clock;
  #max: number;
  #window: number;
  #delay: number;
  #calls: TimedOperation<(s: AbortSignal) => Promise<ProcessorOutcome>, ProcessorOutcome>;
  constructor(
    store: CommerceStore,
    provider: PaymentProvider,
    clock: Clock,
    limits: PaymentLimits = {},
  ) {
    if (
      typeof provider?.lookup !== 'function' ||
      typeof provider.submit !== 'function' ||
      typeof clock?.now !== 'function'
    )
      throw new TypeError('Invalid payment dependency');
    this.#provider = provider;
    this.#clock = clock;
    this.#max = integer(limits.components ?? 200);
    this.#delay = integer(limits.recoveryDelayMs ?? 30000);
    this.#window = integer(
      limits.retryWindowMs ?? Math.min(86400000, provider.retentionMs),
      1,
      integer(provider.retentionMs),
    );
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
  }
  async #load(ctx: Context, k: EntityKey, s: AbortSignal): Promise<Snapshot | null> {
    const r = await this.#store.load(ctx, k, s);
    checkedVersion(r, k);
    return r;
  }
  async load(input: Context, paymentId: string, signal: AbortSignal): Promise<Payment | null> {
    const ctx = context(input),
      k = key('payment', paymentId);
    const r = await this.#load(ctx, k, signal);
    if (!r) return null;
    const p = decodePayment(r.value, this.#max);
    requireValid(p.tenant === ctx.tenant && p.id === k.id && p.version === r.version);
    return p;
  }
  async #attempt(
    ctx: Context,
    attemptId: string,
    s: AbortSignal,
  ): Promise<{ value: Attempt; version: number } | null> {
    const row = await this.#load(ctx, key('payment_attempt', attemptId), s);
    if (!row) return null;
    const value = decodeAttempt(row.value, this.#max);
    requireValid(value.lookup.tenant === ctx.tenant && value.lookup.attemptId === attemptId);
    return { value, version: row.version };
  }
  async attempt(
    input: Context,
    attemptId: string,
    signal: AbortSignal,
  ): Promise<PaymentResult | null> {
    return (
      (await this.#attempt(context(input), identifier(attemptId), signal))?.value.result ?? null
    );
  }
  async execute(
    input: Command,
    action: PaymentAction,
    signal: AbortSignal,
  ): Promise<PrivatePaymentResult> {
    checkAbort(signal);
    const c = checkedCommand(input),
      a = normalize(action, c.ctx.tenant, this.#max);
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
  ): Promise<PrivatePaymentResult> {
    const digest = await commandDigest({ expected: c.expected, action: a }, s, {
      items: this.#max * 12 + 100,
    });
    let record = await this.#attempt(c.ctx, attemptId, s);
    if (!record) {
      try {
        const prepared = await this.#begin(c, a, attemptId, digest, s);
        await this.#commit(
          c.ctx,
          key('payment_attempt', attemptId),
          'start',
          digest,
          [prepared.change],
          s,
        );
      } catch (error) {
        record = await this.#attempt(c.ctx, attemptId, s);
        if (!record) throw error;
      }
      record ??= await this.#attempt(c.ctx, attemptId, s);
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
    const c = checkedCommand(input),
      a = normalize(action, c.ctx.tenant, this.#max);
    requireValid(c.expected === 0 && a.kind === 'authorize');
    natural(deadline);
    return this.#store.withinDeadline(
      async (s) =>
        this.#begin(
          c,
          a,
          await paymentAttemptId(c, a.paymentId, s),
          await commandDigest({ expected: c.expected, action: a }, s, {
            items: this.#max * 12 + 100,
          }),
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
    const ctx = context(input),
      row = await this.#attempt(ctx, identifier(attemptId), signal);
    requireValid(row && row.value.lookup.kind === 'authorize');
    if (
      row.value.stopped ||
      row.value.result.status === 'succeeded' ||
      row.value.result.status === 'failed'
    )
      return null;
    return writeEntity(
      ctx,
      key('payment_attempt', attemptId),
      row.version,
      { ...row.value, stopped: true, vaultId: null },
      'attempt.submission_stopped',
      {},
    );
  }
  async #begin(
    c: Command,
    a: Action,
    attemptId: string,
    digest: string,
    s: AbortSignal,
    deadline?: number,
  ): Promise<Prepared<PaymentResult>> {
    const ctx = c.ctx;
    const previous = await this.load(ctx, a.paymentId, s);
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
      if (attemptId.startsWith('reversal_')) {
        const workKey = key('order_refund_work', p.id);
        const work = await this.#load(ctx, workKey, s);
        parts.push(
          writeEntity(ctx, workKey, work?.version ?? 0, { attemptId }, 'order.refund_scheduled', {
            attemptId,
          }),
        );
      }
    }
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
    const now = natural(this.#clock.now());
    const attempt: Attempt = {
      lookup,
      inputDigest: digest,
      submitBefore: Math.min(natural(now + this.#window), deadline ?? Number.MAX_SAFE_INTEGER),
      ...(deadline === undefined
        ? {}
        : { missingUntil: natural(now + this.#provider.retentionMs) }),
      vaultId: a.kind === 'authorize' ? a.vaultId : null,
      lines,
      result,
    };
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
        due: [{ queue: 'payment_recovery', key: target, dueAt: now }],
      },
    );
    const change = mergeMutations(ctx, parts);
    return {
      change: deadline === undefined ? change : { ...change, validUntil: attempt.submitBefore },
      result,
    };
  }
  async #commit(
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
  async reconcile(
    input: Context,
    attemptId: string,
    signal: AbortSignal,
    expectedAccount?: string,
  ): Promise<PrivatePaymentResult> {
    const ctx = Object.freeze(context(input));
    identifier(attemptId);
    return this.#store.withinDeadline(async (s) => {
      const r = await this.#attempt(ctx, attemptId, s);
      requireValid(
        r &&
          (expectedAccount === undefined || r.value.lookup.account === identifier(expectedAccount)),
      );
      if (r.value.lookup.kind === 'authorize' && r.value.result.status === 'succeeded') {
        await this.#observeExpiry(ctx, r.value.lookup, s);
        return r.value.result;
      }
      return this.#drive(ctx, r.value, r.version, s);
    }, signal);
  }
  async #observeExpiry(
    ctx: Context,
    lookup: ReturnType<typeof lookupInput>,
    s: AbortSignal,
  ): Promise<void> {
    const p = await this.load(ctx, lookup.paymentId, s);
    if (p?.state !== 'authorized') return;
    const reply = outcome(
      await this.#calls
        .run((sig) => this.#provider.lookup(structuredClone(lookup), sig), s)
        .catch(() => {
          checkAbort(s);
          return { ...lookup, status: 'unknown' as const };
        }),
      lookup,
    );
    if (reply.status !== 'expired') return;
    requireValid(reply.externalId === p.authorization);
    const target = key('payment', p.id);
    const transition = writeEntity(
      ctx,
      target,
      p.version,
      { ...p, state: decidePayment(p.state, 'expired'), version: natural(p.version + 1) },
      'payment.authorization_expired',
      { attemptId: lookup.attemptId },
    );
    try {
      await this.#commit(
        ctx,
        key('payment_attempt', lookup.attemptId),
        'expire',
        await commandDigest([lookup.attemptId, p.authorization], s),
        [transition],
        s,
      );
    } catch (error) {
      if (
        !(error instanceof VersionConflictError) ||
        (await this.load(ctx, p.id, s))?.state === 'authorized'
      )
        throw error;
    }
  }
  async #paymentForAttempt(
    ctx: Context,
    lookup: Attempt['lookup'],
    s: AbortSignal,
  ): Promise<Payment> {
    const payment = await this.load(ctx, lookup.paymentId, s);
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
  async #drive(
    ctx: Context,
    a: Attempt,
    version: number,
    s: AbortSignal,
  ): Promise<PrivatePaymentResult> {
    if (a.result.status === 'failed' || a.result.status === 'succeeded') return a.result;
    const original = a.lookup;
    await this.#paymentForAttempt(ctx, original, s);
    let reply: ProcessorOutcome;
    let declinedFromAbsence = false;
    if (original.kind === 'refund' && original.amount.minor === '0')
      reply = { ...original, status: 'succeeded' };
    else
      try {
        const lookupStarted = natural(this.#clock.now());
        reply = outcome(
          await this.#calls.run((sig) => this.#provider.lookup(structuredClone(original), sig), s),
          original,
        );
        if (
          reply.status === 'missing' &&
          a.result.status === 'pending' &&
          lookupStarted >= a.submitBefore &&
          this.#clock.now() < (a.missingUntil ?? 0)
        ) {
          declinedFromAbsence = true;
          reply = { ...original, status: 'declined' };
        }
        if (
          !a.stopped &&
          reply.status === 'missing' &&
          this.#clock.now() < a.submitBefore &&
          a.result.status === 'pending'
        ) {
          const latest = await this.#attempt(ctx, original.attemptId, s);
          requireValid(latest);
          if (latest.version !== version) return latest.value.result;
          if (this.#clock.now() < a.submitBefore)
            reply = outcome(
              await this.#calls.run(
                (sig) =>
                  this.#provider.submit(
                    {
                      ...structuredClone(original),
                      vaultId: a.vaultId,
                      submitBefore: a.submitBefore,
                    },
                    sig,
                  ),
                s,
              ),
              original,
            );
        }
      } catch {
        checkAbort(s);
        reply = { ...original, status: 'unknown' };
      }
    for (let retry = 0; ; retry++) {
      try {
        return await this.#finish(ctx, a, version, reply, s);
      } catch (error) {
        const latest = await this.#attempt(ctx, a.lookup.attemptId, s);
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
  async #finish(
    ctx: Context,
    a: Attempt,
    version: number,
    reply: ProcessorOutcome,
    s: AbortSignal,
  ): Promise<PrivatePaymentResult> {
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
    const p = await this.#paymentForAttempt(ctx, l, s);
    const parts: Mutation[] = [];
    let next = p;
    if (terminal || status !== a.result.status) {
      if (l.kind === 'refund') {
        requireValid(p.state === 'captured' && a.result.refundId);
        const targetRefund = refundKey(l.attemptId, a.result.refundId);
        const refund = await this.#load(ctx, targetRefund, s);
        requireValid(
          refund &&
            refund.value.attemptId === l.attemptId &&
            refund.value.state === 'pending' &&
            refund.value.id === a.result.refundId &&
            refund.value.paymentId === p.id &&
            Array.isArray(refund.value.lines),
        );
        const reservedAmount = amount(refund.value.amount);
        requireValid(
          reservedAmount.currency === l.amount.currency &&
            reservedAmount.minor === l.amount.minor &&
            sameRefundLines(refundLines(refund.value.lines, this.#max), a.lines),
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
            refund.version,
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
        if (p.active !== l.attemptId) return this.#latest(ctx, l.attemptId, s);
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
        parts.push(
          writeEntity(ctx, claim, 0, { attemptId: l.attemptId }, 'processor.claimed', {
            attemptId: l.attemptId,
          }),
        );
      }
    }
    const result = { ...a.result, status, paymentState: next.state, paymentVersion: next.version };
    const value = { ...a, result, vaultId: terminal ? null : a.vaultId };
    parts.push({
      ...writeEntity(
        ctx,
        target,
        version,
        value,
        terminal ? 'attempt.completed' : 'attempt.pending',
        { kind: l.kind, status },
      ),
      due: [
        {
          queue: 'payment_recovery',
          key: target,
          dueAt: terminal ? null : natural(this.#clock.now() + this.#delay),
        },
      ],
    });
    await this.#commit(
      ctx,
      target,
      `observe_${version}`,
      await commandDigest([version, reply.status, reply.externalId ?? null, p.version], s),
      parts,
      s,
    );
    return reply.status === 'challenge' ? { ...result, challengeRef: reply.challengeRef! } : result;
  }
  async #latest(ctx: Context, attemptId: string, s: AbortSignal): Promise<PaymentResult> {
    const persisted = await this.#attempt(ctx, attemptId, s);
    requireValid(persisted);
    return persisted.value.result;
  }
  async reverse(input: Context, paymentId: string, signal: AbortSignal): Promise<Payment> {
    const ctx = context(input);
    return this.#store.withinDeadline(async (s) => {
      const p = await this.load(ctx, paymentId, s);
      requireValid(p);
      if (paymentReversed(p)) return p;
      await this.#compensate(ctx, p, s);
      const result = await this.load(ctx, paymentId, s);
      requireValid(result);
      return result;
    }, signal);
  }
  async #compensate(ctx: Context, p: Payment, s: AbortSignal): Promise<void> {
    if (p.active) {
      await this.reconcile(ctx, p.active, s, p.account);
      return;
    }
    const command: Command = { ctx, expected: p.version, key: id(`order_cancel_${p.version}`) };
    const attemptId = `reversal_${await paymentAttemptId(command, p.id, s)}`;
    if (p.state === 'authorized') {
      await this.#executeAttempt(command, { kind: 'void', paymentId: p.id }, attemptId, s);
      return;
    }
    requireValid(p.state === 'captured');
    // A pending refund's quantities stay fenced until the payment recovery worker settles it.
    if (p.components.some((c) => c.reserved)) {
      const k = key('order_refund_work', p.id),
        work = await this.#store.load(ctx, k, s);
      checkedVersion(work, k);
      if (work) {
        const attemptId = identifier(work.value.attemptId);
        const attempt = await this.attempt(ctx, attemptId, s);
        if (
          attempt?.paymentId === p.id &&
          attempt.kind === 'refund' &&
          attempt.status === 'pending'
        )
          await this.reconcile(ctx, attemptId, s, p.account);
      }
      return;
    }
    const lines = p.components
      .filter((c) => c.returned < c.units)
      .map((c) => ({ component: c.id, units: c.units - c.returned }));
    await this.#executeAttempt(
      command,
      { kind: 'refund', paymentId: p.id, refundId: attemptId, lines },
      attemptId,
      s,
    );
  }
  async close(signal?: AbortSignal): Promise<void> {
    await Promise.all([this.#calls.close(signal), this.#store.close(signal)]);
  }
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}
