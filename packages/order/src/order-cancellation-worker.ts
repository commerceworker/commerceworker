import {
  type Command,
  type CommerceStore,
  checkedVersion,
  mergeMutations,
  runCommand,
  type TimedStore,
  VersionConflictError,
  writeEntity,
} from '@commerceworker/events';
import { type InventoryService, verifyPurchaseStock } from '@commerceworker/inventory';
import { type PaymentService, paymentReversed } from '@commerceworker/payment';
import {
  type Clock,
  type Context,
  checkAbort,
  context,
  type ErrorCode,
  fields,
  id,
  integer,
  isErrorCode,
  isIdentifier,
  natural,
  requireValid,
  safeDiagnostic,
} from '@commerceworker/util';
import { defaultOrderLimits, orderReadCeilings } from './limits.ts';
import { decodeStoredOrder, type Order } from './order.ts';
import { OrderHistory } from './order-history.ts';
import { guard, knownOptions, recordKey, type StoreTiming, timedStore } from './records.ts';

export type OrderCancellationOptions = StoreTiming &
  Readonly<{
    store: CommerceStore;
    inventory: InventoryService;
    payments: PaymentService;
    clock: Clock;
    /** Stock slices per reservation. Default 1,000. */
    slices?: number;
    /** Largest page `run` accepts. Default 100, at most 1,000. */
    page?: number;
    /**
     * Consecutive deferrals that are not a reversal still in flight before an order is parked.
     * Default 8, at most 100.
     */
    maxFailures?: number;
    /** First retry delay. Each further deferral doubles it. Default 60 seconds. */
    retryBaseMs?: number;
    /** Longest retry delay. Default one hour. */
    retryMaxMs?: number;
  }>;
export type CancellationAttempt = Readonly<{
  orderId: string;
  orderVersion: number;
  failures: number;
  state: 'waiting' | 'parked';
  /**
   * Why the order could not finish: `pending` while a void or refund is still in flight at the
   * processor, `unreversed` when none is in flight but the payment is still not reversed (for
   * example a declined refund), otherwise the failed step's code. Only `pending` never parks.
   */
  reason: ErrorCode | 'pending' | 'unreversed';
}>;
export type OrderCancellationPage = Readonly<{
  cancelled: readonly string[];
  deferred: readonly string[];
  parked: readonly string[];
  failures: readonly Readonly<{ id: string; code: ErrorCode }>[];
  next: string | null;
}>;
const queue = 'order_cancellation';
function readAttempt(value: unknown, orderId: string): CancellationAttempt {
  fields(value, ['orderId', 'orderVersion', 'failures', 'state', 'reason']);
  const { state, reason } = value;
  requireValid(
    value.orderId === orderId &&
      (state === 'waiting' || state === 'parked') &&
      typeof reason === 'string' &&
      (reason === 'pending' || reason === 'unreversed' || isErrorCode(reason)),
  );
  return {
    orderId,
    orderVersion: natural(value.orderVersion, 1),
    failures: natural(value.failures),
    state,
    reason: reason as CancellationAttempt['reason'],
  };
}

/**
 * Completes order cancellations: confirms the stock release, reverses the payment and marks the
 * order cancelled. `run` pages the tenant's `order_cancellation` queue, backs off orders that cannot
 * finish yet and parks them after `maxFailures` consecutive errors; a pending reversal never parks.
 */
export class OrderCancellationWorker {
  #store: TimedStore;
  #owned: boolean;
  #history: OrderHistory;
  #inventory: InventoryService;
  #payments: PaymentService;
  #clock: Clock;
  #slices: number;
  #page: number;
  #maxFailures: number;
  #baseMs: number;
  #maxMs: number;
  constructor(options: OrderCancellationOptions) {
    knownOptions(options, [
      'store',
      'inventory',
      'payments',
      'clock',
      'slices',
      'page',
      'maxFailures',
      'retryBaseMs',
      'retryMaxMs',
      'timeoutMs',
      'storeTimeoutMs',
      'concurrency',
    ]);
    const { store, inventory, payments, clock } = options;
    if (
      typeof store?.load !== 'function' ||
      typeof inventory?.load !== 'function' ||
      typeof payments?.load !== 'function' ||
      typeof payments.reverse !== 'function' ||
      typeof clock?.now !== 'function'
    )
      throw new TypeError('Invalid order cancellation dependency');
    this.#slices = integer(
      options.slices ?? defaultOrderLimits.slices,
      1,
      orderReadCeilings.slices,
    );
    this.#page = integer(options.page ?? 100, 1, 1000);
    this.#maxFailures = integer(options.maxFailures ?? 8, 1, 100);
    this.#baseMs = integer(options.retryBaseMs ?? 60000, 1, 86400000);
    this.#maxMs = integer(options.retryMaxMs ?? 3600000, this.#baseMs, 604800000);
    const timed = timedStore(store, clock, options);
    this.#store = timed.store;
    this.#owned = timed.owned;
    this.#history = new OrderHistory({ store: this.#store, clock });
    this.#inventory = inventory;
    this.#payments = payments;
    this.#clock = clock;
  }
  /**
   * Advances one cancelling order. Returns it still `cancelling` while the payment reversal is
   * unconfirmed, and `cancelled` once stock is released and the payment is reversed or absent.
   */
  async resume(input: Context, orderId: string, signal: AbortSignal): Promise<Order> {
    checkAbort(signal);
    const ctx = context(input),
      target = recordKey('order', orderId);
    return this.#store.withinDeadline(async (s) => {
      const o = await this.#history.load(ctx, target.id, s);
      requireValid(o && (o.state === 'cancelling' || o.state === 'cancelled'));
      if (o.state === 'cancelled') return o;
      const reservation = await this.#inventory.load(ctx, o.reservationId, s);
      requireValid(
        reservation &&
          reservation.orderId === o.id &&
          reservation.checkoutId === o.checkoutId &&
          reservation.state === 'released' &&
          reservation.slices.every((slice) => slice.released === slice.quantity),
      );
      verifyPurchaseStock(
        await this.#history.archivedQuote(ctx, o, s),
        reservation,
        orderReadCeilings.lines,
        this.#slices,
      );
      let payment = await this.#payments.load(ctx, o.id, s);
      requireValid(
        o.payable === '0'
          ? !payment
          : payment && payment.amount.minor === o.payable && payment.amount.currency === o.currency,
      );
      if (payment && !paymentReversed(payment))
        payment = await this.#payments.reverse(ctx, o.id, s);
      checkAbort(s);
      if (o.payable === '0') requireValid(!payment);
      else {
        requireValid(
          payment && payment.amount.minor === o.payable && payment.amount.currency === o.currency,
        );
        if (!paymentReversed(payment)) return o;
      }
      const c: Command = { ctx, expected: o.version, key: id('complete_cancel') };
      return runCommand(
        this.#store,
        c,
        target,
        { kind: 'complete_cancel' },
        async () => {
          const next: Order = { ...o, version: natural(o.version + 1), state: 'cancelled' };
          const change = mergeMutations(ctx, [
            guard(ctx, 'payment', o.id, payment?.version ?? 0),
            guard(ctx, 'reservation', reservation.id, reservation.version),
            {
              ...writeEntity(ctx, target, o.version, next, 'order.cancelled', {}),
              due: [{ queue, key: target, dueAt: null }],
            },
          ]);
          return { result: next, change };
        },
        (v) => {
          const result = decodeStoredOrder(ctx.tenant, o.id, o.version + 1, v);
          requireValid(
            result.state === 'cancelled' &&
              result.checkoutId === o.checkoutId &&
              result.reservationId === o.reservationId &&
              result.quoteHash === o.quoteHash,
          );
          return result;
        },
        s,
        queue,
      );
    }, signal);
  }
  /**
   * Processes one page of due cancellations, one order at a time. An abort stops the page. Any other
   * failure is reported in `failures` and the page continues. An order that cannot finish yet is
   * deferred with a doubling delay, guarded on its version; after `maxFailures` consecutive
   * errors it is parked: removed from the queue and recorded for reconciliation. A reversal that
   * is still pending keeps polling, at most every `retryMaxMs`, and never parks.
   */
  async run(
    input: Context,
    after: string | null,
    limit: number,
    signal: AbortSignal,
  ): Promise<OrderCancellationPage> {
    checkAbort(signal);
    const ctx = context(input),
      size = natural(limit, 1, this.#page);
    requireValid(after === null || typeof after === 'string');
    return this.#store.withinDeadline(async (s) => {
      const page = await this.#store.due(ctx, { queue, after, limit: size }, s);
      requireValid(Array.isArray(page.items) && page.items.length <= size);
      const cancelled: string[] = [],
        deferred: string[] = [],
        parked: string[] = [],
        failures: { id: string; code: ErrorCode }[] = [];
      for (const item of page.items) {
        checkAbort(s);
        const orderId: unknown = item?.id;
        if (item?.kind !== 'order' || !isIdentifier(orderId)) {
          failures.push({ id: isIdentifier(orderId) ? orderId : 'unknown', code: 'invalid' });
          continue;
        }
        let reason: CancellationAttempt['reason'];
        try {
          const order = await this.resume(ctx, orderId, s);
          if (order.state === 'cancelled') {
            cancelled.push(orderId);
            continue;
          }
          // Wait without limit only while a void or refund is in flight; a reversal that came
          // back declined is retried, but counts toward parking.
          reason = (await this.#inFlight(ctx, orderId, s)) ? 'pending' : 'unreversed';
        } catch (error) {
          checkAbort(s);
          if (error instanceof VersionConflictError) continue;
          reason = safeDiagnostic(error).code;
          failures.push({ id: orderId, code: reason });
        }
        try {
          const attempt = await this.#defer(ctx, orderId, reason, s);
          if (attempt?.state === 'parked') parked.push(orderId);
          else if (attempt) deferred.push(orderId);
        } catch (error) {
          checkAbort(s);
          // A conflict means another worker moved the order or its backoff first.
          if (!(error instanceof VersionConflictError))
            failures.push({ id: orderId, code: safeDiagnostic(error).code });
        }
      }
      return { cancelled, deferred, parked, failures, next: page.next };
    }, signal);
  }
  /** The recorded deferral state of an order's cancellation, or null when it was never deferred. */
  async attempt(
    input: Context,
    orderId: string,
    signal: AbortSignal,
  ): Promise<CancellationAttempt | null> {
    checkAbort(signal);
    const ctx = context(input),
      target = recordKey('order_cancellation_attempt', orderId);
    const row = await this.#store.load(ctx, target, signal);
    checkedVersion(row, target);
    return row ? readAttempt(row.value, target.id) : null;
  }
  async #inFlight(ctx: Context, orderId: string, s: AbortSignal): Promise<boolean> {
    const payment = await this.#payments.load(ctx, orderId, s);
    return (
      payment !== null &&
      (payment.active !== null || payment.components.some((c) => c.reserved > 0))
    );
  }
  async #defer(
    ctx: Context,
    orderId: string,
    reason: CancellationAttempt['reason'],
    s: AbortSignal,
  ): Promise<CancellationAttempt | null> {
    const order = await this.#history.load(ctx, orderId, s);
    if (order?.state !== 'cancelling') return null;
    const target = recordKey('order_cancellation_attempt', orderId);
    const row = await this.#store.load(ctx, target, s);
    const version = checkedVersion(row, target);
    const prior = row ? readAttempt(row.value, orderId) : null;
    // A reversal that is still pending is normal (bank refunds can take days): keep polling with
    // a capped delay and never park for it. Only consecutive errors count toward parking.
    const waiting = reason === 'pending';
    const failures = waiting ? 0 : natural((prior?.failures ?? 0) + 1);
    // Retrying cannot settle a payment that needs merchant reconciliation: park it at once.
    const park = !waiting && (failures >= this.#maxFailures || reason === 'reconciliation');
    const step = waiting ? version : failures - 1;
    const delay = Math.min(this.#maxMs, this.#baseMs * 2 ** Math.min(step, 30));
    const attempt: CancellationAttempt = {
      orderId,
      orderVersion: order.version,
      failures,
      state: park ? 'parked' : 'waiting',
      reason,
    };
    return runCommand(
      this.#store,
      { ctx, expected: version, key: id(`defer_${order.version}_${version}`) },
      target,
      { kind: 'defer', orderVersion: order.version, failures, reason },
      async () => {
        const write = writeEntity(
          ctx,
          target,
          version,
          attempt,
          park ? 'order.cancellation_parked' : 'order.cancellation_deferred',
          { failures, reason },
        );
        return {
          result: attempt,
          change: mergeMutations(ctx, [
            guard(ctx, 'order', orderId, order.version),
            {
              ...write,
              due: [
                {
                  queue,
                  key: recordKey('order', orderId),
                  dueAt: park ? null : natural(this.#clock.now() + delay),
                },
              ],
            },
          ]),
        };
      },
      (v) => {
        const recorded = readAttempt(v, orderId);
        requireValid(recorded.failures === failures && recorded.orderVersion === order.version);
        return recorded;
      },
      s,
      queue,
    );
  }
  async close(signal?: AbortSignal): Promise<void> {
    if (this.#owned) await this.#store.close(signal);
  }
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}
