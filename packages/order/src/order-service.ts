import {
  type Command,
  type CommerceStore,
  checkedCommand,
  checkedVersion,
  commandDigest,
  type JsonObject,
  type Mutation,
  mergeMutations,
  type Prepared,
  runCommand,
  TimedStore,
  VersionConflictError,
  writeEntity,
} from '@commerce-primitives/events';
import {
  type InventoryService,
  type Reservation,
  remainingReservationQuantity,
  verifyPurchaseStock,
} from '@commerce-primitives/inventory';
import { type PaymentService, paymentReversed } from '@commerce-primitives/payment';
import { type Quote, quoteDigest } from '@commerce-primitives/pricing';
import {
  type Clock,
  type Context,
  context,
  fields,
  id,
  identifier,
  integer,
  natural,
  requireValid,
} from '@commerce-primitives/util';
import {
  decideOrder,
  type Order,
  type OrderCommand,
  orderCommand,
  readOrder,
  verifyShipmentLines,
} from './order.ts';
import { type ArchivedQuote, archiveQuote } from './snapshot.ts';

export type Placement = Readonly<{ checkoutId: string; reservationId: string; quote: Quote }>;
export interface OrderServiceOptions {
  readonly store: CommerceStore;
  readonly inventory: InventoryService;
  readonly payments: PaymentService;
  readonly clock: Clock;
  readonly lines?: number;
  readonly fulfillments?: number;
  readonly allocations?: number;
  readonly snapshotBytes?: number;
  readonly timeoutMs?: number;
  readonly storeTimeoutMs?: number;
  readonly concurrency?: number;
}
const key = (kind: string, value: string) => ({ kind, id: identifier(value) });
function guard(ctx: Context, kind: string, value: string, expected: number): Mutation {
  return {
    tenant: ctx.tenant,
    guards: [{ key: key(kind, value), expected }],
    writes: [],
    facts: [],
    due: [],
  };
}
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
export class OrderService {
  #store: TimedStore;
  #inventory: InventoryService;
  #payments: PaymentService;
  #clock: Clock;
  #lines: number;
  #shipments: number;
  #allocations: number;
  #bytes: number;
  constructor(options: OrderServiceOptions) {
    const { inventory, payments, clock } = options;
    if (
      typeof inventory?.load !== 'function' ||
      typeof inventory.prepareSettlement !== 'function' ||
      typeof payments?.load !== 'function' ||
      typeof payments.execute !== 'function' ||
      typeof payments.reverse !== 'function' ||
      typeof payments.reconcile !== 'function' ||
      typeof clock?.now !== 'function'
    )
      throw new TypeError('Invalid order dependency');
    this.#inventory = inventory;
    this.#payments = payments;
    this.#clock = clock;
    this.#lines = integer(options.lines ?? 100);
    this.#shipments = integer(options.fulfillments ?? 100);
    this.#allocations = integer(options.allocations ?? 4096);
    this.#bytes = integer(options.snapshotBytes ?? 131072);
    this.#store = new TimedStore(
      options.store,
      clock,
      options.storeTimeoutMs,
      options.concurrency,
      options.timeoutMs,
    );
  }
  #decode(ctx: Context, orderId: string, version: number, value: unknown): Order {
    const o = readOrder(value, this.#lines, this.#shipments);
    requireValid(o.id === orderId && o.tenant === ctx.tenant && o.version === version);
    return o;
  }
  async load(input: Context, orderId: string, s: AbortSignal): Promise<Order | null> {
    const ctx = context(input),
      target = key('order', orderId),
      row = await this.#store.load(ctx, target, s);
    checkedVersion(row, target);
    if (!row) return null;
    return this.#decode(ctx, orderId, row.version, row.value);
  }
  async #hash(q: ArchivedQuote, s: AbortSignal): Promise<string> {
    return commandDigest(q, s, { bytes: this.#bytes, items: 1 + this.#bytes });
  }
  async history(
    input: Context,
    orderId: string,
    signal: AbortSignal,
  ): Promise<ArchivedQuote | null> {
    const ctx = context(input);
    return this.#store.withinDeadline(async (s) => {
      const order = await this.load(ctx, orderId, s);
      return order ? this.#archivedQuote(ctx, order, s) : null;
    }, signal);
  }
  #verifyStock(quote: ArchivedQuote, reservation: Reservation): void {
    verifyPurchaseStock(quote, reservation, this.#lines, Math.max(1, reservation.slices.length));
  }
  async #archivedQuote(ctx: Context, order: Order, signal: AbortSignal): Promise<ArchivedQuote> {
    const target = key('order_quote', order.id);
    const row = await this.#store.load(ctx, target, signal);
    checkedVersion(row, target, 1);
    requireValid(row);
    const quote = row.value as ArchivedQuote;
    requireValid(
      quote.tenant === ctx.tenant && (await this.#hash(quote, signal)) === order.quoteHash,
    );
    return quote;
  }
  async #placement(
    input: Placement,
    signal: AbortSignal,
  ): Promise<{ checkoutId: string; reservationId: string; quote: ArchivedQuote }> {
    fields(input, ['checkoutId', 'reservationId', 'quote']);
    const checkoutId = identifier(input.checkoutId),
      reservationId = identifier(input.reservationId),
      quote = archiveQuote(input.quote, this.#lines, this.#allocations);
    const { digest, ...payload } = input.quote;
    const wire = JSON.stringify(payload, (_, v: unknown) =>
      typeof v === 'bigint' ? String(v) : v,
    );
    requireValid((await quoteDigest(wire, signal, this.#bytes * 4)) === digest);
    return { checkoutId, reservationId, quote };
  }
  async preparePlacement(
    input: Command,
    orderId: string,
    placement: Placement,
    signal: AbortSignal,
    expectedPaymentVersion?: number,
  ): Promise<Prepared<Order>> {
    const c = checkedCommand(input),
      p = await this.#placement(placement, signal);
    identifier(orderId);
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
          const order = this.#decode(c.ctx, orderId, 1, v);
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
      a = orderCommand(action, this.#lines),
      target = key('order', orderId);
    return this.#store.withinDeadline(
      (s) =>
        runCommand(
          this.#store,
          c,
          target,
          a,
          async (active) => {
            const current = await this.load(c.ctx, orderId, active);
            requireValid(current);
            checkedVersion(
              { key: target, version: current.version, schemaVersion: 1, value: current },
              target,
              c.expected,
            );
            const next = decideOrder(current, a, this.#lines, this.#shipments);
            const parts: Mutation[] = [];
            if (a.kind === 'dispatch' || a.kind === 'close') {
              const payment = await this.#payments.load(c.ctx, orderId, active);
              requireValid(
                next.payable === '0'
                  ? !payment
                  : payment?.state === 'captured' &&
                      payment.amount.minor === next.payable &&
                      payment.amount.currency === next.currency,
              );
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
              const quote = await this.#archivedQuote(c.ctx, current, active);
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
            const order = this.#decode(c.ctx, orderId, c.expected + 1, v);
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
  async resumeCancellation(input: Context, orderId: string, signal: AbortSignal): Promise<Order> {
    const ctx = context(input),
      target = key('order', orderId);
    return this.#store.withinDeadline(async (s) => {
      const o = await this.load(ctx, orderId, s);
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
      this.#verifyStock(await this.#archivedQuote(ctx, o, s), reservation);
      let payment = await this.#payments.load(ctx, orderId, s);
      requireValid(
        o.payable === '0'
          ? !payment
          : payment && payment.amount.minor === o.payable && payment.amount.currency === o.currency,
      );
      if (payment && !paymentReversed(payment)) {
        payment = await this.#payments.reverse(ctx, orderId, s);
      }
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
              due: [{ queue: 'order_cancellation', key: target, dueAt: null }],
            },
          ]);
          return { result: next, change };
        },
        (v) => {
          const result = this.#decode(ctx, orderId, o.version + 1, v);
          requireValid(
            result.state === 'cancelled' &&
              result.checkoutId === o.checkoutId &&
              result.reservationId === o.reservationId &&
              result.quoteHash === o.quoteHash,
          );
          return result;
        },
        s,
        'order_cancellation',
      );
    }, signal);
  }
  async close(s?: AbortSignal): Promise<void> {
    await this.#store.close(s);
  }
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}
