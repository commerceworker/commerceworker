import {
  type CommerceStore,
  encodeCanonicalJson,
  type Mutation,
  mergeMutations,
  type Prepared,
  writeEntity,
} from '@commerceworker/events';
import {
  CapacityError,
  type Context,
  checkAbort,
  natural,
  requireValid,
} from '@commerceworker/util';
import { InsufficientStockError } from './insufficient-stock-error.ts';
import { InventoryBusyError } from './inventory-busy-error.ts';
import {
  type HoldRequest,
  type Reservation,
  type ReservationSlice,
  verifyReservationHold,
} from './reservation.ts';
import { availableStock, stockKey as keyForStock, readStock, type StockRef } from './stock.ts';

type Group = StockRef & { lines: ReservationSlice[] };
export function groups(slices: readonly ReservationSlice[], maxKeys: number): Group[] {
  const grouped = new Map<string, Group>();
  for (const s of slices) {
    const k = `${s.location}/${s.sku}`;
    let g = grouped.get(k);
    if (!g) {
      if (grouped.size >= maxKeys) throw new CapacityError();
      g = { sku: s.sku, location: s.location, lines: [] };
      grouped.set(k, g);
    }
    g.lines.push(s);
  }
  return [...grouped.values()];
}

/** Builds the complete hold mutation from the validated reservation and guarded stock snapshots. */
export async function prepareHoldChange(
  store: Pick<CommerceStore, 'load'>,
  ctx: Context,
  result: Reservation,
  at: number,
  signal: AbortSignal,
  maxKeys = 500,
  maxLiveSlices = 600,
): Promise<Mutation> {
  checkAbort(signal);
  const { slices, expiresAt } = result;
  const key = { kind: 'reservation', id: result.id };
  const parts: Mutation[] = [];
  const short = new Set<string>();
  let validUntil = expiresAt;
  for (const g of groups(slices, maxKeys)) {
    const stockKey = await keyForStock(g, signal);
    const stock = readStock(await store.load(ctx, stockKey, signal), stockKey, ctx, g);
    const quantity = g.lines.reduce((n, l) => natural(n + l.quantity), 0);
    let count = g.lines.length;
    for (const h of stock?.holds ?? []) {
      if (h.expiresAt <= at) throw new InventoryBusyError(h.reservationId);
      validUntil = Math.min(validUntil, h.expiresAt);
      count += h.slices;
    }
    if (!stock || quantity > availableStock(stock)) {
      for (const l of g.lines) short.add(l.lineId);
      continue;
    }
    if (count > maxLiveSlices) throw new CapacityError();
    const value = {
      ...stock,
      version: natural(stock.version + 1),
      held: stock.held + quantity,
      holds: [
        ...stock.holds,
        { reservationId: result.id, quantity, slices: g.lines.length, expiresAt },
      ],
    };
    parts.push(
      writeEntity(ctx, stockKey, stock.version, value, 'stock.held', {
        reservationId: result.id,
        quantity,
      }),
    );
  }
  if (short.size) throw new InsufficientStockError([...short]);
  const reservation = writeEntity(ctx, key, 0, result, 'reservation.held', {
    checkoutId: result.checkoutId,
    expiresAt,
  });
  parts.push({
    ...reservation,
    facts: [
      ...reservation.facts,
      ...slices.map((slice) => ({
        key,
        schemaVersion: 1,
        type: 'reservation.line_held',
        payload: { ...slice },
      })),
    ],
    due: [{ queue: 'hold_expiry', key, dueAt: expiresAt }],
    validUntil,
  });
  return mergeMutations(ctx, parts);
}

/** Checks the returned reservation and rebuilds the exact authorized stock writes from storage. */
export async function verifyPreparedHold(
  store: Pick<CommerceStore, 'load'>,
  ctx: Context,
  request: HoldRequest,
  prepared: Prepared<Reservation>,
  now: number,
  signal: AbortSignal,
  maxLines = 100,
  maxQuantity = 9999,
  policy: Readonly<{ ttlMs: number; maxKeys: number; maxLiveSlices: number }> = {
    ttlMs: 900000,
    maxKeys: 100,
    maxLiveSlices: 500,
  },
): Promise<Prepared<Reservation>> {
  checkAbort(signal);
  const result = verifyReservationHold(ctx.tenant, request, prepared.result, maxLines, maxQuantity);
  const limits = { items: 65536, bytes: 1048576 };
  const supplied = encodeCanonicalJson(prepared.change, limits);
  requireValid(result.expiresAt > now && result.expiresAt - now <= natural(policy.ttlMs, 1));
  const change = await prepareHoldChange(
    store,
    ctx,
    result,
    natural(now),
    signal,
    natural(policy.maxKeys, 1, 500),
    natural(policy.maxLiveSlices, 1, 600),
  );
  requireValid(supplied === encodeCanonicalJson(change, limits));
  return { result, change };
}
