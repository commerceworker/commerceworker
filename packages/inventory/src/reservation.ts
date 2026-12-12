import {
  boundedList,
  CommerceError,
  fields,
  identifier,
  natural,
  requireValid,
} from '@commerceworker/util';
import type { StockRef } from './stock.ts';

/**
 * Fixed ceilings for decoding stored reservations. Configured limits apply only to new holds and
 * settlements, so lowering them never makes an existing reservation unreadable.
 */
export const reservationReadLimits: Readonly<{ maxSlices: number; maxQuantity: number }> =
  Object.freeze({ maxSlices: 1000, maxQuantity: 1_000_000 });
export type HoldLine =
  | Readonly<{ kind: 'digital'; lineId: string; quantity: number }>
  | (StockRef & Readonly<{ kind: 'physical'; lineId: string; quantity: number }>);
export type HoldRequest = Readonly<{ id: string; checkoutId: string; lines: readonly HoldLine[] }>;
export type ReservationSlice = StockRef &
  Readonly<{ lineId: string; quantity: number; consumed: number; released: number }>;
export function sliceKey(line: Pick<ReservationSlice, 'lineId' | 'location'>): string {
  return `${line.lineId}/${line.location}`;
}
export function readReservation(
  value: unknown,
  tenant: string,
  id: string,
  version: number,
): Reservation {
  const r = decodeReservation(value);
  requireValid(r.id === id && r.tenant === tenant && r.version === version);
  return r;
}
export function remainingReservationQuantity(
  slice: Pick<ReservationSlice, 'quantity' | 'consumed' | 'released'>,
): number {
  const quantity = natural(slice.quantity, 1);
  const unconsumed = quantity - natural(slice.consumed, 0, quantity);
  return unconsumed - natural(slice.released, 0, unconsumed);
}
export type Reservation = Readonly<{
  id: string;
  tenant: string;
  checkoutId: string;
  orderId: string | null;
  version: number;
  expiresAt: number;
  state: 'held' | 'allocated' | 'released' | 'consumed' | 'expired';
  slices: readonly ReservationSlice[];
}>;
export type DispatchSlice = Readonly<{ lineId: string; location: string; quantity: number }>;
export type Settlement =
  | Readonly<{ id: string; kind: 'allocate'; checkoutId: string; orderId: string }>
  | Readonly<{ id: string; kind: 'release'; checkoutId: string; orderId?: string }>
  | Readonly<{ id: string; kind: 'dispatch'; orderId: string; lines: readonly DispatchSlice[] }>
  | Readonly<{ id: string; kind: 'expire' }>;
export function holdRequest(
  request: HoldRequest,
  maxLines: number,
  maxQuantity: number,
): HoldRequest {
  fields(request, ['id', 'checkoutId', 'lines']);
  const r: Record<string, unknown> = { ...request };
  requireValid(Array.isArray(r.lines));
  const seen = new Set<string>(),
    skus = new Map<string, string>();
  const lines = [...boundedList(r.lines as readonly unknown[], maxLines)].map((input): HoldLine => {
    fields(input, ['lineId', 'kind', 'quantity', 'sku', 'location']);
    const l: Record<string, unknown> = { ...input };
    const lineId = identifier(l.lineId),
      quantity = natural(l.quantity, 1, maxQuantity);
    if (l.kind === 'digital') {
      fields(l, ['lineId', 'kind', 'quantity']);
      requireValid(!skus.has(lineId));
      skus.set(lineId, '');
      return { kind: 'digital', lineId, quantity };
    }
    fields(l, ['lineId', 'kind', 'quantity', 'sku', 'location']);
    requireValid(l.kind === 'physical');
    const sku = identifier(l.sku),
      location = identifier(l.location),
      k = `${lineId}/${location}`;
    requireValid(!seen.has(k) && (!skus.has(lineId) || skus.get(lineId) === sku));
    seen.add(k);
    skus.set(lineId, sku);
    return { kind: 'physical', lineId, quantity, sku, location };
  });
  requireValid(lines.length > 0);
  return { id: identifier(r.id), checkoutId: identifier(r.checkoutId), lines };
}
export function settlement(action: Settlement, maxLines: number, maxQuantity: number): Settlement {
  fields(action, ['kind', 'id', 'checkoutId', 'orderId', 'lines']);
  const a: Record<string, unknown> = { ...action };
  const id = identifier(a.id);
  switch (a.kind) {
    case 'allocate':
      fields(a, ['kind', 'id', 'checkoutId', 'orderId']);
      return {
        kind: a.kind,
        id,
        checkoutId: identifier(a.checkoutId),
        orderId: identifier(a.orderId),
      };
    case 'release':
      fields(a, ['kind', 'id', 'checkoutId', 'orderId']);
      return {
        kind: a.kind,
        id,
        checkoutId: identifier(a.checkoutId),
        ...(a.orderId === undefined ? {} : { orderId: identifier(a.orderId) }),
      };
    case 'expire':
      fields(a, ['kind', 'id']);
      return { kind: a.kind, id };
    case 'dispatch': {
      fields(a, ['kind', 'id', 'orderId', 'lines']);
      const seen = new Set<string>();
      requireValid(Array.isArray(a.lines));
      const lines = [...boundedList(a.lines as readonly unknown[], maxLines)].map((l) => {
        fields(l, ['lineId', 'location', 'quantity']);
        const lineId = identifier(l.lineId),
          location = identifier(l.location),
          k = `${lineId}/${location}`;
        requireValid(!seen.has(k));
        seen.add(k);
        return { lineId, location, quantity: natural(l.quantity, 1, maxQuantity) };
      });
      return { id, kind: a.kind, orderId: identifier(a.orderId), lines };
    }
    default:
      throw new CommerceError('invalid');
  }
}
/** Decodes a stored reservation against the fixed read ceilings. */
export function decodeReservation(v: unknown): Reservation {
  fields(v, ['id', 'tenant', 'checkoutId', 'orderId', 'version', 'expiresAt', 'state', 'slices']);
  const state = v.state;
  requireValid(
    state === 'held' ||
      state === 'allocated' ||
      state === 'consumed' ||
      state === 'released' ||
      state === 'expired',
  );
  const orderId = v.orderId === null ? null : identifier(v.orderId);
  if (state === 'allocated' || state === 'consumed') requireValid(orderId);
  if (state === 'held' || state === 'expired') requireValid(orderId === null);
  requireValid(Array.isArray(v.slices));
  const seen = new Set<string>();
  const skuByLine = new Map<string, string>();
  const slices = boundedList(v.slices, reservationReadLimits.maxSlices).map((s: unknown) => {
    fields(s, ['lineId', 'sku', 'location', 'quantity', 'consumed', 'released']);
    const quantity = natural(s.quantity, 1, reservationReadLimits.maxQuantity),
      consumed = natural(s.consumed, 0, quantity),
      released = natural(s.released, 0, quantity - consumed);
    const lineId = identifier(s.lineId),
      sku = identifier(s.sku),
      location = identifier(s.location),
      key = `${lineId}/${location}`;
    const previousSku = skuByLine.get(lineId);
    requireValid(!seen.has(key) && (previousSku === undefined || previousSku === sku));
    seen.add(key);
    skuByLine.set(lineId, sku);
    if (state === 'held') requireValid(consumed + released === 0);
    if (state === 'consumed') requireValid(consumed === quantity);
    if (state === 'expired') requireValid(released === quantity);
    if (state === 'allocated') requireValid(released === 0);
    if (state === 'released')
      requireValid(consumed + released === quantity && (orderId !== null || consumed === 0));
    return { lineId, sku, location, quantity, consumed, released };
  });
  if ((state === 'allocated' || state === 'released') && slices.length > 0)
    requireValid(slices.some((s) => s.consumed < s.quantity));
  return {
    id: identifier(v.id),
    tenant: identifier(v.tenant),
    checkoutId: identifier(v.checkoutId),
    orderId,
    version: natural(v.version, 1),
    expiresAt: natural(v.expiresAt),
    state,
    slices,
  };
}
export function verifyReservationHold(
  tenant: string,
  request: HoldRequest,
  value: unknown,
  maxLines = 100,
  maxQuantity = 9999,
): Reservation {
  const expected = holdRequest(request, maxLines, maxQuantity);
  const held = decodeReservation(value);
  requireValid(
    held.tenant === identifier(tenant) &&
      held.id === expected.id &&
      held.checkoutId === expected.checkoutId &&
      held.version === 1 &&
      held.state === 'held',
  );
  const physical = new Map(
    expected.lines.filter((line) => line.kind === 'physical').map((line) => [sliceKey(line), line]),
  );
  requireValid(physical.size === held.slices.length);
  for (const slice of held.slices) {
    const line = physical.get(sliceKey(slice));
    requireValid(line && line.sku === slice.sku && line.quantity === slice.quantity);
  }
  return held;
}
export function decideSettlement(
  reservation: Reservation,
  action: Settlement,
  at: number,
  maxLines = 100,
  maxQuantity = 9999,
): Reservation {
  const r = decodeReservation(reservation),
    a = settlement(action, maxLines, maxQuantity);
  natural(at);
  requireValid(r.id === a.id);
  const next = { ...r, version: natural(r.version + 1) };
  switch (a.kind) {
    case 'allocate':
      requireValid(r.state === 'held' && a.checkoutId === r.checkoutId && at < r.expiresAt);
      return { ...next, state: 'allocated', orderId: a.orderId };
    case 'expire':
    case 'release': {
      if (a.kind === 'expire') requireValid(r.state === 'held' && at >= r.expiresAt);
      else
        requireValid(
          (r.state === 'held' || r.state === 'allocated') &&
            a.checkoutId === r.checkoutId &&
            (a.orderId ?? null) === r.orderId,
        );
      return {
        ...next,
        state: r.state === 'held' && at >= r.expiresAt ? 'expired' : 'released',
        slices: r.slices.map((s) => ({ ...s, released: s.quantity - s.consumed })),
      };
    }
    case 'dispatch': {
      requireValid(
        r.state === 'allocated' &&
          a.orderId === r.orderId &&
          (a.lines.length > 0 || r.slices.length === 0),
      );
      const moves = new Map(a.lines.map((l) => [sliceKey(l), l.quantity]));
      const slices = r.slices.map((s) => {
        const k = sliceKey(s),
          q = moves.get(k) ?? 0;
        moves.delete(k);
        return { ...s, consumed: natural(s.consumed + q, 0, s.quantity) };
      });
      requireValid(moves.size === 0);
      return {
        ...next,
        slices,
        state: slices.every((s) => s.quantity === s.consumed) ? 'consumed' : 'allocated',
      };
    }
  }
}
