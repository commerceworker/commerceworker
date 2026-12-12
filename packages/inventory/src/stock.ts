import {
  checkedVersion,
  commandDigest,
  type EntityKey,
  type Prepared,
  type Snapshot,
  writeEntity,
} from '@commerceworker/events';
import {
  boundedList,
  type Context,
  fields,
  identifier,
  natural,
  requireValid,
} from '@commerceworker/util';
export type StockRef = Readonly<{ sku: string; location: string }>;
export type HeldStock = Readonly<{
  reservationId: string;
  quantity: number;
  slices: number;
  expiresAt: number;
}>;
export type StockLevel = StockRef &
  Readonly<{
    tenant: string;
    version: number;
    onHand: number;
    held: number;
    allocated: number;
    holds: readonly HeldStock[];
  }>;
export function availableStock(level: Pick<StockLevel, 'onHand' | 'held' | 'allocated'>): number {
  const onHand = natural(level.onHand);
  const held = natural(level.held, 0, onHand);
  const remaining = onHand - held;
  return remaining - natural(level.allocated, 0, remaining);
}
/**
 * Fixed ceiling on held slices when decoding a stored stock level. The configured
 * `maxLiveSlices` applies only when admitting a new hold.
 */
export const stockReadSlices = 1000;
export function stockRef(v: StockRef): StockRef {
  requireValid(v !== null && typeof v === 'object');
  return { sku: identifier(v.sku), location: identifier(v.location) };
}
export async function stockKey(ref: StockRef, signal: AbortSignal): Promise<EntityKey> {
  const { sku, location } = stockRef(ref);
  return { kind: 'stock', id: await commandDigest([location, sku], signal) };
}
/** Decodes a stored stock level against the fixed read ceiling. */
export function decodeStock(v: unknown): StockLevel {
  fields(v, ['sku', 'location', 'tenant', 'version', 'onHand', 'held', 'allocated', 'holds']);
  const sku = identifier(v.sku),
    location = identifier(v.location),
    onHand = natural(v.onHand),
    allocated = natural(v.allocated);
  requireValid(Array.isArray(v.holds));
  const seen = new Set<string>();
  let held = 0,
    slices = 0;
  const holds = boundedList(v.holds, stockReadSlices).map((h: unknown) => {
    fields(h, ['reservationId', 'quantity', 'slices', 'expiresAt']);
    const reservationId = identifier(h.reservationId);
    requireValid(!seen.has(reservationId));
    seen.add(reservationId);
    const quantity = natural(h.quantity, 1),
      n = natural(h.slices, 1, quantity);
    held = natural(held + quantity);
    slices = natural(slices + n, 1, stockReadSlices);
    return { reservationId, quantity, slices: n, expiresAt: natural(h.expiresAt) };
  });
  requireValid(v.held === held && allocated <= onHand - held);
  return {
    sku,
    location,
    tenant: identifier(v.tenant),
    version: natural(v.version, 1),
    onHand,
    allocated,
    held,
    holds,
  };
}
export function readStock(
  row: Snapshot | null,
  key: EntityKey,
  ctx: Context,
  ref: StockRef,
): StockLevel | null {
  checkedVersion(row, key);
  if (!row) return null;
  const s = decodeStock(row.value);
  requireValid(
    s.tenant === ctx.tenant &&
      s.sku === ref.sku &&
      s.location === ref.location &&
      s.version === row.version,
  );
  return s;
}
export function stockAdjustment(
  ctx: Context,
  key: EntityKey,
  stock: StockLevel | null,
  ref: StockRef,
  delta: number,
): Prepared<StockLevel> {
  requireValid(Number.isSafeInteger(delta) && delta !== 0);
  const version = stock?.version ?? 0;
  const onHand = natural(
    (stock?.onHand ?? 0) + delta,
    (stock?.allocated ?? 0) + (stock?.held ?? 0),
  );
  const result = {
    ...stockRef(ref),
    tenant: ctx.tenant,
    version: natural(version + 1),
    onHand,
    held: stock?.held ?? 0,
    holds: stock?.holds ?? [],
    allocated: stock?.allocated ?? 0,
  };
  return {
    result,
    change: writeEntity(ctx, key, version, result, 'stock.adjusted', { delta, onHand }),
  };
}
