import {
  decideFulfillment,
  type Fulfillment,
  type FulfillmentLine,
  fulfillment,
  fulfillmentLines,
  fulfillmentQuantities,
} from '@commerceworker/fulfillment';
import { currency } from '@commerceworker/money';
import {
  boundedList,
  CapacityError,
  fields,
  identifier,
  natural,
  requireValid,
  uniqueIndex,
} from '@commerceworker/util';
import { orderReadCeilings } from './limits.ts';
export type OrderLine = Readonly<{
  id: string;
  kind: 'physical' | 'digital';
  ordered: number;
  allocated: number;
  dispatched: number;
  delivered: number;
}>;
export type OrderState =
  | 'placed'
  | 'partially_fulfilled'
  | 'fulfilled'
  | 'closed'
  | 'cancelling'
  | 'cancelled';
export type Order = Readonly<{
  id: string;
  tenant: string;
  checkoutId: string;
  reservationId: string;
  version: number;
  state: OrderState;
  quoteHash: string;
  currency: string;
  payable: string;
  lines: readonly OrderLine[];
  fulfillments: readonly Fulfillment[];
}>;
export type OrderCommand =
  | Readonly<{ kind: 'allocate'; fulfillmentId: string; lines: readonly FulfillmentLine[] }>
  | Readonly<{ kind: 'dispatch'; fulfillmentId: string; lines?: readonly FulfillmentLine[] }>
  | Readonly<{ kind: 'deliver'; fulfillmentId: string; lines?: readonly FulfillmentLine[] }>
  | Readonly<{ kind: 'withdraw'; fulfillmentId: string; lines?: readonly FulfillmentLine[] }>
  | Readonly<{ kind: 'cancel' | 'close' }>;
function sliceKey(line: FulfillmentLine): string {
  return JSON.stringify([line.lineId, line.location]);
}
export function verifyShipmentLines(
  shipment: Fulfillment,
  lines: readonly FulfillmentLine[],
): void {
  requireValid(shipment.lines.length === lines.length);
  const quantities = new Map(shipment.lines.map((line) => [sliceKey(line), line.quantity]));
  requireValid(lines.every((line) => quantities.get(sliceKey(line)) === line.quantity));
}
export function orderCommand(a: OrderCommand, limit: number): OrderCommand {
  requireValid(a !== null && typeof a === 'object' && !Array.isArray(a));
  if (a.kind === 'allocate') {
    fields(a, ['kind', 'fulfillmentId', 'lines']);
    return {
      kind: a.kind,
      fulfillmentId: identifier(a.fulfillmentId),
      lines: fulfillmentLines(a.lines, limit),
    };
  }
  if (a.kind === 'dispatch' || a.kind === 'deliver' || a.kind === 'withdraw') {
    if (a.lines === undefined) {
      fields(a, ['kind', 'fulfillmentId']);
      return { kind: a.kind, fulfillmentId: identifier(a.fulfillmentId) };
    }
    fields(a, ['kind', 'fulfillmentId', 'lines']);
    const lines = [...fulfillmentLines(a.lines, limit)].sort((a, b) => {
      const first = sliceKey(a),
        second = sliceKey(b);
      return first < second ? -1 : first > second ? 1 : 0;
    });
    return { kind: a.kind, fulfillmentId: identifier(a.fulfillmentId), lines };
  }
  fields(a, ['kind']);
  requireValid(a.kind === 'cancel' || a.kind === 'close');
  return { kind: a.kind };
}
export function readOrder(v: unknown, limit: number, shipments: number): Order {
  fields(v, [
    'id',
    'tenant',
    'checkoutId',
    'reservationId',
    'version',
    'state',
    'quoteHash',
    'currency',
    'payable',
    'lines',
    'fulfillments',
  ]);
  const state = v.state;
  requireValid(
    state === 'placed' ||
      state === 'partially_fulfilled' ||
      state === 'fulfilled' ||
      state === 'closed' ||
      state === 'cancelling' ||
      state === 'cancelled',
  );
  requireValid(
    typeof v.payable === 'string' &&
      /^(0|[1-9][0-9]{0,23})$/.test(v.payable) &&
      typeof v.quoteHash === 'string' &&
      /^[a-f0-9]{64}$/.test(v.quoteHash),
  );
  requireValid(Array.isArray(v.lines) && Array.isArray(v.fulfillments));
  const lines = boundedList(v.lines, limit).map((l: unknown): OrderLine => {
    fields(l, ['id', 'kind', 'ordered', 'allocated', 'dispatched', 'delivered']);
    requireValid(l.kind === 'physical' || l.kind === 'digital');
    const ordered = natural(l.ordered, 1),
      dispatched = natural(l.dispatched, 0, ordered);
    return {
      id: identifier(l.id),
      kind: l.kind,
      ordered,
      dispatched,
      allocated: natural(l.allocated, 0, ordered - dispatched),
      delivered: natural(l.delivered, 0, dispatched),
    };
  });
  requireValid(uniqueIndex(lines, (l) => l.id, limit).size);
  const fs = boundedList(v.fulfillments, shipments).map((f) => fulfillment(f, limit));
  uniqueIndex(fs, (f) => f.id, shipments);
  requireValid(fs.every((f) => f.orderId === v.id));
  const tally = new Map(
    lines.map((l) => [
      l.id,
      { kind: l.kind, ordered: l.ordered, allocated: 0, dispatched: 0, delivered: 0 },
    ]),
  );
  for (const f of fs) {
    requireValid(f.state !== 'pending');
    const digital = f.lines[0]!.location === null;
    for (const [lineId, quantity] of fulfillmentQuantities(f.lines, limit)) {
      const t = tally.get(lineId);
      requireValid(t && (t.kind === 'digital') === digital && quantity <= t.ordered);
      if (f.state === 'allocated') t.allocated = natural(t.allocated + quantity);
      if (f.state === 'dispatched' || f.state === 'delivered')
        t.dispatched = natural(t.dispatched + quantity);
      if (f.state === 'delivered') t.delivered = natural(t.delivered + quantity);
    }
  }
  requireValid(
    lines.every((l) => {
      const t = tally.get(l.id)!;
      return (
        t.allocated === l.allocated && t.dispatched === l.dispatched && t.delivered === l.delivered
      );
    }),
  );
  const anyDispatched = lines.some((l) => l.dispatched > 0),
    allDispatched = lines.every((l) => l.ordered === l.dispatched);
  requireValid(
    anyDispatched ===
      (state === 'partially_fulfilled' || state === 'fulfilled' || state === 'closed') &&
      allDispatched === (state === 'fulfilled' || state === 'closed'),
  );
  if (state === 'closed') requireValid(lines.every((l) => l.delivered === l.ordered));
  if (state === 'cancelled' || state === 'cancelling')
    requireValid(lines.every((l) => l.allocated === 0));
  return {
    id: identifier(v.id),
    tenant: identifier(v.tenant),
    checkoutId: identifier(v.checkoutId),
    reservationId: identifier(v.reservationId),
    version: natural(v.version, 1),
    quoteHash: v.quoteHash,
    state,
    currency: currency(v.currency as string),
    payable: v.payable,
    lines,
    fulfillments: fs,
  };
}
/** Decodes a stored order row against the fixed read ceilings and checks its identity. */
export function decodeStoredOrder(
  tenant: string,
  orderId: string,
  version: number,
  value: unknown,
): Order {
  const o = readOrder(value, orderReadCeilings.lines, orderReadCeilings.fulfillments);
  requireValid(o.id === orderId && o.tenant === tenant && o.version === version);
  return o;
}
export function allocatableOrderQuantities(
  input: Order,
  lineLimit = 100,
  shipmentLimit = 100,
): ReadonlyMap<string, number> {
  const order = readOrder(input, lineLimit, shipmentLimit);
  const canAllocate =
    (order.state === 'placed' || order.state === 'partially_fulfilled') &&
    order.fulfillments.length < shipmentLimit;
  return new Map(
    order.lines.map((line) => [
      line.id,
      canAllocate ? line.ordered - line.dispatched - line.allocated : 0,
    ]),
  );
}
export function pendingDeliveryQuantities(
  input: Order,
  lineLimit = 100,
  shipmentLimit = 100,
): ReadonlyMap<string, number> {
  const order = readOrder(input, lineLimit, shipmentLimit);
  return new Map(order.lines.map((line) => [line.id, line.dispatched - line.delivered]));
}
export function decideOrder(
  input: Order,
  command: OrderCommand,
  lineLimit = 100,
  shipmentLimit = 100,
): Order {
  const o = readOrder(input, lineLimit, shipmentLimit),
    a = orderCommand(command, lineLimit);
  const next = { ...o, version: natural(o.version + 1) };
  if (a.kind === 'close') {
    requireValid(o.state === 'fulfilled' && o.lines.every((l) => l.delivered === l.ordered));
    return { ...next, state: 'closed' };
  }
  if (a.kind === 'cancel') {
    requireValid(o.state === 'placed' && o.lines.every((l) => !l.dispatched));
    return {
      ...next,
      state: 'cancelling',
      lines: o.lines.map((l) => ({ ...l, allocated: 0 })),
      fulfillments: o.fulfillments.map((f) =>
        f.state === 'allocated' ? decideFulfillment(f, 'cancel', lineLimit) : f,
      ),
    };
  }
  requireValid(
    o.state === 'placed' ||
      o.state === 'partially_fulfilled' ||
      (a.kind === 'deliver' && o.state === 'fulfilled'),
  );
  requireValid('fulfillmentId' in a);
  const fs = [...o.fulfillments],
    index = fs.findIndex((f) => f.id === a.fulfillmentId);
  let f: Fulfillment;
  if (a.kind === 'allocate') {
    requireValid(index < 0);
    if (fs.length >= shipmentLimit) throw new CapacityError();
    f = decideFulfillment(
      { id: a.fulfillmentId, orderId: o.id, state: 'pending', lines: a.lines },
      'allocate',
      lineLimit,
    );
    fs.push(f);
  } else {
    requireValid(index >= 0);
    f = decideFulfillment(fs[index]!, a.kind === 'withdraw' ? 'cancel' : a.kind, lineLimit);
    if (a.lines) verifyShipmentLines(f, a.lines);
    fs[index] = f;
  }
  const counts = fulfillmentQuantities(f.lines, lineLimit);
  const indexed = new Map(o.lines.map((l) => [l.id, l]));
  const digital = f.lines[0]!.location === null;
  for (const lineId of counts.keys()) {
    const line = indexed.get(lineId);
    requireValid(line && (line.kind === 'digital') === digital);
  }
  const lines = o.lines.map((l) => {
    const q = counts.get(l.id) ?? 0;
    const dispatched = natural(l.dispatched + (a.kind === 'dispatch' ? q : 0), 0, l.ordered);
    const allocated = natural(
      l.allocated +
        (a.kind === 'allocate' ? q : a.kind === 'withdraw' || a.kind === 'dispatch' ? -q : 0),
      0,
      l.ordered - dispatched,
    );
    return {
      ...l,
      allocated,
      dispatched,
      delivered: natural(l.delivered + (a.kind === 'deliver' ? q : 0), 0, dispatched),
    };
  });
  const state =
    a.kind === 'dispatch'
      ? lines.every((l) => l.dispatched === l.ordered)
        ? 'fulfilled'
        : 'partially_fulfilled'
      : o.state;
  return { ...next, lines, fulfillments: fs, state };
}
