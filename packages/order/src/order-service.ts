import {
  type Command,
  type CommerceStore,
  checkedCommand,
  checkedVersion,
  type JsonObject,
  type Mutation,
  mergeMutations,
  type Prepared,
  runCommand,
  type TimedStore,
  VersionConflictError,
  writeEntity,
} from '@commerceworker/events';
import {
  type InventoryService,
  type Reservation,
  remainingReservationQuantity,
  verifyPurchaseStock,
} from '@commerceworker/inventory';
import type { PaymentService } from '@commerceworker/payment';
import { type Quote, quoteDigest } from '@commerceworker/pricing';
import {
  type Clock,
  type Context,
  checkAbort,
  fields,
  identifier,
  natural,
  requireValid,
} from '@commerceworker/util';
import { type OrderLimits, orderLimits, orderReadCeilings } from './limits.ts';
import {
  decideOrder,
  decodeStoredOrder,
  type Order,
  type OrderCommand,
  orderCommand,
  verifyShipmentLines,
} from './order.ts';
import { OrderCancellationWorker } from './order-cancellation-worker.ts';
import { OrderHistory } from './order-history.ts';
import {
  verifyCloseFunding,
  verifyDispatchFunding,
  verifyPlacementComponents,
} from './payment-funding.ts';
import { guard, recordKey as key, knownOptions, type StoreTiming, timedStore } from './records.ts';
import { type ArchivedQuote, archiveDigest, archiveQuote } from './snapshot.ts';

export type Placement = Readonly<{ checkoutId: string; reservationId: string; quote: Quote }>;
export type OrderServiceOptions = StoreTiming &
  Partial<OrderLimits> &
  Readonly<{
    store: CommerceStore;
    inventory: InventoryService;
    payments: PaymentService;
    clock: Clock;
  }>;
function validateFulfillmentStock(o: Order, r: Reservation, checkAllocations = true): void {
  const stock = new Map(
    r.slices.map((slice) => [
      JSON.stringify([slice.lineId, slice.location]),
      { available: remainingReservationQuantity(slice), consumed: slice.consumed },
    ]),
  );
  for (const shipment of o.fulfillments) {
    if (shipment.state === 'cancelled' || (!checkAllocations && shipment.state === 'allocated'))
      continue;
    for (const line of shipment.lines) {
      if (line.location === null) continue;
      const slice = stock.get(JSON.stringify([line.lineId, line.location]));
      requireValid(slice);
      if (shipment.state === 'allocated')
        slice.available = natural(slice.available - line.quantity);
      else slice.consumed = natural(slice.consumed - line.quantity);
    }
  }
  requireValid([...stock.values()].every((slice) => slice.consumed === 0));
}
/**
 * Places orders from engine-issued quotes and applies fulfillment commands. Reads go through
 * `OrderHistory`; cancellation completion goes through `OrderCancellationWorker`.
 */
export class OrderService {
  #store: TimedStore;
  #owned: boolean;
  #history: OrderHistory;
  #cancellations: OrderCancellationWorker;
  #inventory: InventoryService;
  #payments: PaymentService;
  #clock: Clock;
  #limits: OrderLimits;
  constructor(options: OrderServiceOptions) {
    knownOptions(options, [
      'store',
      'inventory',
      'payments',
      'clock',
      'lines',
      'fulfillments',
      'allocations',
      'slices',
      'snapshotBytes',
      'timeoutMs',
      'storeTimeoutMs',
      'concurrency',
    ]);
    const { store, inventory, payments, clock } = options;
    if (
      typeof store?.load !== 'function' ||
      typeof inventory?.load !== 'function' ||
      typeof inventory.prepareSettlement !== 'function' ||
      typeof payments?.load !== 'function' ||
      typeof payments.execute !== 'function' ||
      typeof payments.reverse !== 'function' ||
      typeof payments.reconcile !== 'function' ||
      typeof clock?.now !== 'function'
    )
      throw new TypeError('Invalid order dependency');
    this.#limits = orderLimits({
      lines: options.lines,
      fulfillments: options.fulfillments,
      allocations: options.allocations,
      slices: options.slices,
      snapshotBytes: options.snapshotBytes,
    });
    this.#inventory = inventory;
    this.#payments = payments;
    this.#clock = clock;
    const timed = timedStore(store, clock, options);
    this.#store = timed.store;
    this.#owned = timed.owned;
    this.#history = new OrderHistory({ store: this.#store, clock });
    this.#cancellations = new OrderCancellationWorker({
      store: this.#store,
      inventory,
      payments,
      clock,
      slices: this.#limits.slices,
    });
  }
  load(input: Context, orderId: string, signal: AbortSignal): Promise<Order | null> {
    return this.#history.load(input, orderId, signal);
  }
  history(input: Context, orderId: string, signal: AbortSignal): Promise<ArchivedQuote | null> {
    return this.#history.history(input, orderId, signal);
  }
  #verifyStock(quote: ArchivedQuote, reservation: Reservation): void {
    verifyPurchaseStock(quote, reservation, orderReadCeilings.lines, this.#limits.slices);
  }
  async #placement(
    input: Placement,
    signal: AbortSignal,
  ): Promise<{ checkoutId: string; reservationId: string; quote: ArchivedQuote }> {
    checkAbort(signal);
    fields(input, ['checkoutId', 'reservationId', 'quote']);
    const checkoutId = identifier(input.checkoutId),
      reservationId = identifier(input.reservationId),
      quote = archiveQuote(input.quote, this.#limits.lines, this.#limits.allocations);
    const { digest, ...payload } = input.quote;
    const wire = JSON.stringify(payload, (_, v: unknown) =>
      typeof v === 'bigint' ? String(v) : v,
    );
    // The quote digest is an unkeyed SHA-256 over the quote's own fields. It detects a quote that
    // changed after the engine issued it, not a forged one: anyone can compute it. Callers of
    // place() and preparePlacement() must pass a quote they obtained from QuoteEngine.
    requireValid((await quoteDigest(wire, signal, this.#limits.snapshotBytes * 4)) === digest);
    return { checkoutId, reservationId, quote };
  }
  /**
   * Checks that placement would admit this quote under the configured limits: line and allocation
   * counts and archived snapshot size. Call it before taking payment, so a quote the order cannot
   * hold is refused before anything is authorized. Throws `capacity` or `invalid`; does no I/O.
   */
  async checkQuote(quote: Quote, signal: AbortSignal): Promise<void> {
    checkAbort(signal);
    await this.#hash(archiveQuote(quote, this.#limits.lines, this.#limits.allocations), signal);
  }
  #hash(quote: ArchivedQuote, signal: AbortSignal): Promise<string> {
    return archiveDigest(quote, signal, this.#limits.snapshotBytes);
  }
  async preparePlacement(
    input: Command,
    orderId: string,
    placement: Placement,
    signal: AbortSignal,
    expectedPaymentVersion?: number,
  ): Promise<Prepared<Order>> {
    const c = checkedCommand(input);
    identifier(orderId);
    const p = await this.#placement(placement, signal);
    return this.#store.withinDeadline(
      async (s) =>
        this.#prepare(c, orderId, p, await this.#hash(p.quote, s), s, expectedPaymentVersion),
      signal,
    );
  }
  async place(
    input: Command,
    orderId: string,
    placement: Placement,
    signal: AbortSignal,
  ): Promise<Order> {
    const c = checkedCommand(input),
      p = await this.#placement(placement, signal),
      target = key('order', orderId);
    return this.#store.withinDeadline(async (s) => {
      const hash = await this.#hash(p.quote, s);
      return runCommand(
        this.#store,
        c,
        target,
        { kind: 'place', checkoutId: p.checkoutId, reservationId: p.reservationId, hash },
        (active) => this.#prepare(c, orderId, p, hash, active),
        (v) => {
          const order = decodeStoredOrder(c.ctx.tenant, target.id, 1, v);
          requireValid(
            c.expected === 0 &&
              order.state === 'placed' &&
              order.checkoutId === p.checkoutId &&
              order.reservationId === p.reservationId &&
              order.quoteHash === hash &&
              order.currency === p.quote.currency &&
              order.payable === p.quote.totals.payable &&
              order.fulfillments.length === 0 &&
              order.lines.length === p.quote.lines.length &&
              order.lines.every((line, i) => {
                const quoted = p.quote.lines[i]!;
                return (
                  line.id === quoted.id &&
                  line.kind === quoted.kind &&
                  line.ordered === quoted.quantity
                );
              }),
          );
          return order;
        },
        s,
      );
    }, signal);
  }
  async #prepare(
    c: Command,
    orderId: string,
    p: { checkoutId: string; reservationId: string; quote: ArchivedQuote },
    hash: string,
    s: AbortSignal,
    expectedPaymentVersion?: number,
  ): Promise<Prepared<Order>> {
    const q = p.quote,
      ctx = c.ctx;
    requireValid(c.expected === 0 && q.tenant === ctx.tenant && this.#clock.now() < q.expiresAt);
    const r = await this.#inventory.load(ctx, p.reservationId, s);
    requireValid(r && r.checkoutId === p.checkoutId);
    this.#verifyStock(q, r);
    const allocation = await this.#inventory.prepareSettlement(
      { ...c, expected: r.version },
      { id: r.id, kind: 'allocate', checkoutId: p.checkoutId, orderId },
      s,
      r,
    );
    const payment = await this.#payments.load(ctx, orderId, s);
    if (expectedPaymentVersion !== undefined && (payment?.version ?? 0) !== expectedPaymentVersion)
      throw new VersionConflictError();
    if (q.totals.payable === '0') requireValid(!payment);
    else
      requireValid(
        payment &&
          (payment.state === 'authorized' || payment.state === 'captured') &&
          payment.amount.currency === q.currency &&
          payment.amount.minor === q.totals.payable,
      );
    if (payment) verifyPlacementComponents(payment, q);
    const result: Order = {
      id: orderId,
      tenant: ctx.tenant,
      checkoutId: p.checkoutId,
      reservationId: r.id,
      version: 1,
      state: 'placed',
      currency: q.currency,
      payable: q.totals.payable,
      quoteHash: hash,
      lines: q.lines.map((l) => ({
        id: l.id,
        kind: l.kind,
        ordered: l.quantity,
        allocated: 0,
        dispatched: 0,
        delivered: 0,
      })),
      fulfillments: [],
    };
    const change = mergeMutations(ctx, [
      guard(ctx, 'payment', orderId, payment?.version ?? 0),
      allocation.change,
      writeEntity(ctx, key('order_quote', orderId), 0, q, 'order.quote_archived', { hash }),
      writeEntity(
        ctx,
        key('checkout_order', p.checkoutId),
        0,
        { orderId },
        'order.checkout_linked',
        { orderId },
      ),
      {
        ...writeEntity(ctx, key('order', orderId), 0, result, 'order.placed', {
          checkoutId: p.checkoutId,
          hash,
        }),
        validUntil: q.expiresAt,
      },
    ]);
    return { change, result };
  }
  async apply(
    input: Command,
    orderId: string,
    action: OrderCommand,
    signal: AbortSignal,
  ): Promise<Order> {
    const c = checkedCommand(input),
      a = orderCommand(action, this.#limits.lines),
      target = key('order', orderId);
    return this.#store.withinDeadline(
      (s) =>
        runCommand(
          this.#store,
          c,
          target,
          a,
          async (active) => {
            const current = await this.#history.load(c.ctx, orderId, active);
            requireValid(current);
            checkedVersion(
              { key: target, version: current.version, schemaVersion: 1, value: current },
              target,
              c.expected,
            );
            const next = decideOrder(current, a, this.#limits.lines, this.#limits.fulfillments);
            const parts: Mutation[] = [];
            const payment =
              a.kind === 'dispatch' || a.kind === 'close'
                ? await this.#payments.load(c.ctx, orderId, active)
                : null;
            if (a.kind === 'dispatch' || a.kind === 'close') {
              requireValid(
                next.payable === '0'
                  ? !payment
                  : payment?.state === 'captured' &&
                      payment.amount.minor === next.payable &&
                      payment.amount.currency === next.currency,
              );
              if (payment && a.kind === 'close') verifyCloseFunding(payment);
              parts.push(guard(c.ctx, 'payment', orderId, payment?.version ?? 0));
            }
            const physicalWithdrawal =
              a.kind === 'withdraw' &&
              current.fulfillments.find((f) => f.id === a.fulfillmentId)?.lines[0]?.location !==
                null;
            if (
              a.kind === 'allocate' ||
              a.kind === 'dispatch' ||
              a.kind === 'cancel' ||
              physicalWithdrawal
            ) {
              const r = await this.#inventory.load(c.ctx, next.reservationId, active);
              requireValid(r && r.orderId === orderId && r.checkoutId === next.checkoutId);
              const quote = await this.#history.archivedQuote(c.ctx, current, active);
              this.#verifyStock(quote, r);
              if (a.kind === 'cancel') {
                requireValid(r.slices.every((slice) => slice.consumed === 0));
                if (r.state === 'released')
                  parts.push(guard(c.ctx, 'reservation', r.id, r.version));
                else
                  parts.push(
                    (
                      await this.#inventory.prepareSettlement(
                        { ...c, expected: r.version },
                        { kind: 'release', id: r.id, orderId, checkoutId: next.checkoutId },
                        active,
                        r,
                      )
                    ).change,
                  );
              } else if (a.kind === 'withdraw') {
                validateFulfillmentStock(current, r, false);
                parts.push(guard(c.ctx, 'reservation', r.id, r.version));
              } else if (a.kind === 'allocate') {
                requireValid(r.state === 'allocated' || r.state === 'consumed');
                validateFulfillmentStock(next, r);
                parts.push(guard(c.ctx, 'reservation', r.id, r.version));
              } else if (a.kind === 'dispatch') {
                requireValid(r.state === 'allocated' || r.state === 'consumed');
                validateFulfillmentStock(current, r);
                const f = next.fulfillments.find((f) => f.id === a.fulfillmentId)!;
                if (payment)
                  verifyDispatchFunding(
                    payment,
                    quote,
                    next,
                    f.lines.map((l) => l.lineId),
                  );
                const physical = f.lines.flatMap((l) =>
                  l.location === null ? [] : [{ ...l, location: l.location }],
                );
                if (physical.length || (!r.slices.length && next.state === 'fulfilled')) {
                  const dispatch = await this.#inventory.prepareSettlement(
                    { ...c, expected: r.version },
                    { kind: 'dispatch', id: r.id, orderId, lines: physical },
                    active,
                    r,
                  );
                  this.#verifyStock(quote, dispatch.result);
                  validateFulfillmentStock(next, dispatch.result);
                  parts.push(dispatch.change);
                } else parts.push(guard(c.ctx, 'reservation', r.id, r.version));
              }
            }
            const fact: JsonObject =
              'fulfillmentId' in a
                ? { fulfillmentId: a.fulfillmentId, state: next.state }
                : { state: next.state };
            const mutation = writeEntity(c.ctx, target, c.expected, next, `order.${a.kind}`, fact);
            const facts =
              a.kind === 'allocate'
                ? [
                    ...mutation.facts,
                    ...a.lines.map((l) => ({
                      key: target,
                      schemaVersion: 1,
                      type: 'fulfillment.line_allocated',
                      payload: { fulfillmentId: a.fulfillmentId, ...l },
                    })),
                  ]
                : mutation.facts;
            parts.push({
              ...mutation,
              facts,
              due:
                a.kind === 'cancel'
                  ? [
                      {
                        queue: 'order_cancellation',
                        key: target,
                        dueAt: natural(this.#clock.now()),
                      },
                    ]
                  : [],
            });
            return { change: mergeMutations(c.ctx, parts), result: next };
          },
          (v) => {
            const order = decodeStoredOrder(c.ctx.tenant, target.id, c.expected + 1, v);
            if (a.kind === 'cancel') requireValid(order.state === 'cancelling');
            else if (a.kind === 'close') requireValid(order.state === 'closed');
            else if ('fulfillmentId' in a) {
              const shipment = order.fulfillments.find((f) => f.id === a.fulfillmentId);
              const states = {
                allocate: 'allocated',
                dispatch: 'dispatched',
                deliver: 'delivered',
                withdraw: 'cancelled',
              } as const;
              requireValid(shipment && shipment.state === states[a.kind]);
              if (a.kind === 'withdraw')
                requireValid(order.state === 'placed' || order.state === 'partially_fulfilled');
              if (a.kind === 'deliver') requireValid(order.state !== 'closed');
              if (a.kind !== 'allocate' && a.lines) verifyShipmentLines(shipment, a.lines);
              if (a.kind === 'allocate')
                requireValid(
                  shipment.lines.length === a.lines.length &&
                    shipment.lines.every((line, i) => {
                      const requested = a.lines[i]!;
                      return (
                        line.lineId === requested.lineId &&
                        line.quantity === requested.quantity &&
                        line.location === requested.location
                      );
                    }),
                );
            }
            return order;
          },
          s,
        ),
      signal,
    );
  }
  /** Advances one cancelling order. Delegates to `OrderCancellationWorker.resume`. */
  resumeCancellation(input: Context, orderId: string, signal: AbortSignal): Promise<Order> {
    return this.#cancellations.resume(input, orderId, signal);
  }
  async close(s?: AbortSignal): Promise<void> {
    if (this.#owned) await this.#store.close(s);
  }
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}
