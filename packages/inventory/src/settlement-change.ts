import {
  type CommerceStore,
  checkedVersion,
  type Mutation,
  mergeMutations,
  type Prepared,
  writeEntity,
} from '@commerceworker/events';
import { type Clock, type Context, natural, requireValid } from '@commerceworker/util';
import { groups } from './hold-change.ts';
import {
  decideSettlement,
  type Reservation,
  readReservation,
  reservationReadLimits,
  type Settlement,
  sliceKey,
} from './reservation.ts';
import { stockKey as keyForStock, readStock } from './stock.ts';
export async function buildSettlement(
  store: CommerceStore,
  ctx: Context,
  before: Reservation,
  a: Settlement,
  at: number,
  active: AbortSignal,
  maxLines: number,
  maxQuantity: number,
  maxKeys: number,
): Promise<Prepared<Reservation>> {
  const key = { kind: 'reservation', id: before.id };
  const result = decideSettlement(before, a, at, maxLines, maxQuantity);
  const previous = new Map(before.slices.map((s) => [sliceKey(s), s]));
  const parts: Mutation[] = [];
  for (const g of groups(result.slices, maxKeys)) {
    let consumed = 0,
      released = 0,
      quantity = 0;
    for (const l of g.lines) {
      const old = previous.get(sliceKey(l))!;
      consumed += l.consumed - old.consumed;
      released += l.released - old.released;
      quantity += l.quantity;
    }
    if (before.state === 'allocated' && !consumed && !released) continue;
    const stockKey = await keyForStock(g, active);
    const stock = readStock(await store.load(ctx, stockKey, active), stockKey, ctx, g);
    requireValid(stock);
    const held = before.state === 'held' ? quantity : 0;
    if (held) {
      const h = stock.holds.find((h) => h.reservationId === before.id);
      requireValid(
        h && h.quantity === held && h.slices === g.lines.length && h.expiresAt === before.expiresAt,
      );
    }
    const allocated = natural(
      stock.allocated +
        (a.kind === 'allocate' ? quantity : 0) -
        consumed -
        (before.state === 'allocated' ? released : 0),
    );
    const value = {
      ...stock,
      version: natural(stock.version + 1),
      onHand: natural(stock.onHand - consumed),
      held: natural(stock.held - held),
      allocated,
      holds: held ? stock.holds.filter((h) => h.reservationId !== before.id) : stock.holds,
    };
    parts.push(
      writeEntity(ctx, stockKey, stock.version, value, `stock.${a.kind}`, {
        reservationId: before.id,
        heldDelta: -held,
        allocatedDelta: allocated - stock.allocated,
        consumed,
      }),
    );
  }
  const validity =
    before.state === 'held'
      ? result.state === 'expired'
        ? { validFrom: before.expiresAt }
        : { validUntil: before.expiresAt }
      : {};
  const reservation = writeEntity(ctx, key, before.version, result, `reservation.${result.state}`, {
    checkoutId: result.checkoutId,
    orderId: result.orderId,
    action: a.kind,
  });
  const facts = [...reservation.facts];
  for (const line of result.slices) {
    const old = previous.get(sliceKey(line))!;
    if (line.consumed !== old.consumed || line.released !== old.released)
      facts.push({
        key,
        schemaVersion: 1,
        type: 'reservation.line_settled',
        payload: {
          lineId: line.lineId,
          location: line.location,
          sku: line.sku,
          consumed: line.consumed - old.consumed,
          released: line.released - old.released,
        },
      });
  }
  parts.push({
    ...reservation,
    facts,
    ...validity,
    due: before.state === 'held' ? [{ queue: 'hold_expiry', key, dueAt: null }] : [],
  });
  return { result, change: mergeMutations(ctx, parts) };
}
/** Derives a settlement from the guarded reservation and current stock snapshots. */
export async function storedSettlement(
  store: CommerceStore,
  ctx: Context,
  action: Settlement,
  clock: Clock,
  signal: AbortSignal,
  version?: number,
): Promise<Prepared<Reservation>> {
  const id = action.id;
  const key = { kind: 'reservation', id };
  const row = await store.load(ctx, key, signal);
  checkedVersion(row, key, version);
  requireValid(row);
  const before = readReservation(row.value, ctx.tenant, id, row.version);
  return buildSettlement(
    store,
    ctx,
    before,
    action,
    natural(clock.now()),
    signal,
    reservationReadLimits.maxSlices,
    reservationReadLimits.maxQuantity,
    500,
  );
}
