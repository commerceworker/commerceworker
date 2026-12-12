import {
  checkedVersion,
  mergeMutations,
  type Page,
  runCommand,
  type TimedStore,
  VersionConflictError,
  writeEntity,
} from '@commerceworker/events';
import {
  AbortedError,
  boundedList,
  type Clock,
  type Context,
  checkAbort,
  context,
  type ErrorCode,
  fields,
  id,
  identifier,
  integer,
  isErrorCode,
  natural,
  type RetryClass,
  requireValid,
  safeDiagnostic,
} from '@commerceworker/util';
import { CHECKOUT_RECOVERY_QUEUE, checkoutState, entityKey } from './checkout.ts';

/** Advances one checkout. `CheckoutService` implements it. */
export interface CheckoutResumer {
  resume(ctx: Context, checkoutId: string, signal: AbortSignal): Promise<unknown>;
}
export interface CheckoutRecoveryFailure {
  readonly id: string;
  readonly code: ErrorCode;
  readonly retry: RetryClass;
}
export interface CheckoutRecoveryPage extends Page<string> {
  /** Checkouts whose resume failed on this page, with a sanitized diagnostic. */
  readonly failures: readonly CheckoutRecoveryFailure[];
  /** Checkouts this page removed from recovery after repeated failures. */
  readonly parked: readonly string[];
}
/** Consecutive recovery failures recorded against one checkout revision. */
export type CheckoutRecoveryStatus = Readonly<{
  checkoutVersion: number;
  failures: number;
  parked: boolean;
  code: ErrorCode;
}>;
export interface CheckoutRecoveryOptions {
  readonly store: TimedStore;
  readonly clock: Clock;
  readonly checkouts: CheckoutResumer;
  readonly maxPage: number;
  readonly pollMs: number;
  readonly maxBackoffMs: number;
  readonly maxFailures: number;
}

function recoveryStatus(value: unknown): CheckoutRecoveryStatus {
  fields(value, ['checkoutVersion', 'failures', 'parked', 'code']);
  const { parked, code } = value;
  requireValid(typeof parked === 'boolean' && isErrorCode(code));
  return {
    checkoutVersion: natural(value.checkoutVersion),
    failures: natural(value.failures, 1),
    parked,
    code: code as ErrorCode,
  };
}

/**
 * Scans due checkouts one page at a time. A checkout whose resume fails is rescheduled with
 * exponential backoff, and parked for merchant reconciliation after repeated failures.
 */
export class CheckoutRecovery {
  #store: TimedStore;
  #clock: Clock;
  #checkouts: CheckoutResumer;
  #page: number;
  #poll: number;
  #backoff: number;
  #failures: number;
  constructor(o: CheckoutRecoveryOptions) {
    if (
      typeof o?.store?.withinDeadline !== 'function' ||
      typeof o.clock?.now !== 'function' ||
      typeof o.checkouts?.resume !== 'function'
    )
      throw new TypeError('Invalid checkout recovery dependency');
    this.#store = o.store;
    this.#clock = o.clock;
    this.#checkouts = o.checkouts;
    this.#page = integer(o.maxPage);
    this.#poll = integer(o.pollMs);
    this.#backoff = integer(o.maxBackoffMs, this.#poll);
    this.#failures = integer(o.maxFailures);
  }
  async recover(
    input: Context,
    after: string | null,
    limit: number,
    signal: AbortSignal,
  ): Promise<CheckoutRecoveryPage> {
    checkAbort(signal);
    const ctx = context(input),
      max = natural(limit, 1, this.#page);
    requireValid(after === null || typeof after === 'string');
    return this.#store.withinDeadline(async (s) => {
      const page = await this.#store.due(
        ctx,
        { queue: CHECKOUT_RECOVERY_QUEUE, after, limit: max },
        s,
      );
      const items: string[] = [];
      const failures: CheckoutRecoveryFailure[] = [];
      const parked: string[] = [];
      for (const k of boundedList(page.items, max)) {
        checkAbort(s);
        requireValid(k?.kind === 'checkout');
        const checkoutId = identifier(k.id);
        try {
          await this.#checkouts.resume(ctx, checkoutId, s);
          items.push(checkoutId);
        } catch (error) {
          checkAbort(s);
          if (error instanceof AbortedError) throw error;
          if (error instanceof VersionConflictError) continue;
          const cause = safeDiagnostic(error);
          failures.push({ id: checkoutId, ...cause });
          try {
            if ((await this.#defer(ctx, checkoutId, cause.code, s)).parked) parked.push(checkoutId);
          } catch (deferral) {
            // The failure is already reported; the entry stays due and the next scan retries.
            checkAbort(s);
            if (deferral instanceof AbortedError) throw deferral;
          }
        }
      }
      return { items, failures, parked, next: page.next };
    }, signal);
  }
  /** Returns the failure record for the checkout's current revision, or null when it has none. */
  async status(
    input: Context,
    checkoutId: string,
    signal: AbortSignal,
  ): Promise<CheckoutRecoveryStatus | null> {
    checkAbort(signal);
    const ctx = context(input),
      k = entityKey('checkout', checkoutId),
      rk = entityKey('checkout_recovery', checkoutId);
    return this.#store.withinDeadline(async (s) => {
      const row = await this.#store.load(ctx, k, s),
        record = await this.#store.load(ctx, rk, s);
      checkedVersion(record, rk);
      if (!record) return null;
      const status = recoveryStatus(record.value);
      return status.checkoutVersion === (row ? natural(row.version, 1) : 0) ? status : null;
    }, signal);
  }
  /**
   * Records a failure against the checkout's current revision, guarded on that revision. The due
   * entry moves to an exponential backoff, or is removed once the failure limit is reached.
   */
  async #defer(
    ctx: Context,
    checkoutId: string,
    code: ErrorCode,
    s: AbortSignal,
  ): Promise<CheckoutRecoveryStatus> {
    const k = entityKey('checkout', checkoutId),
      rk = entityKey('checkout_recovery', checkoutId);
    const row = await this.#store.load(ctx, k, s);
    const version = row ? natural(row.version, 1) : 0;
    const old = await this.#store.load(ctx, rk, s);
    checkedVersion(old, rk);
    const prior = old ? recoveryStatus(old.value) : null;
    const failures = Math.min(
      prior?.checkoutVersion === version ? prior.failures + 1 : 1,
      this.#failures,
    );
    // Retrying cannot settle a payment that needs merchant reconciliation: park it at once.
    const parked = failures >= this.#failures || code === 'reconciliation';
    const delay = Math.min(this.#poll * 2 ** (failures - 1), this.#backoff);
    const now = natural(this.#clock.now());
    // Never back off past the checkout's own deadline: expiry must still run on time.
    // A row that does not decode gets no cap; the failure itself is already recorded.
    const live = row ? decodedOrNull(row.value) : null;
    const cap =
      live && live.state !== 'compensating' && now < live.deadline ? live.deadline : Infinity;
    const dueAt = parked ? null : natural(Math.min(now + delay, cap));
    const result: CheckoutRecoveryStatus = { checkoutVersion: version, failures, parked, code };
    checkAbort(s);
    return runCommand(
      this.#store,
      { ctx, key: id(`recovery_${version}_${failures}`), expected: old?.version ?? 0 },
      rk,
      { checkoutVersion: version, failures },
      async () => ({
        result,
        change: mergeMutations(ctx, [
          {
            tenant: ctx.tenant,
            guards: [{ key: k, expected: version }],
            writes: [],
            facts: [],
            due: [{ queue: CHECKOUT_RECOVERY_QUEUE, key: k, dueAt }],
          },
          writeEntity(
            ctx,
            rk,
            old?.version ?? 0,
            result,
            parked ? 'checkout.recovery_parked' : 'checkout.recovery_deferred',
            dueAt === null ? { failures, code } : { failures, code, dueAt },
          ),
        ]),
      }),
      recoveryStatus,
      s,
      'checkout_recovery',
    );
  }
}
function decodedOrNull(value: unknown): ReturnType<typeof checkoutState> | null {
  try {
    return checkoutState(value);
  } catch {
    return null;
  }
}
