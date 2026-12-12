import { boundedList, identifier, natural, requireValid } from '@commerce-primitives/util';
import type { ReservationSlice } from './reservation.ts';

export function verifyPurchaseStock(
  quote: unknown,
  reservation: Readonly<{
    tenant: string;
    slices: readonly Pick<ReservationSlice, 'lineId' | 'location' | 'sku' | 'quantity'>[];
  }>,
  maxLines = 100,
  maxSlices = 100,
): void {
  requireValid(
    quote &&
      typeof quote === 'object' &&
      'tenant' in quote &&
      identifier(quote.tenant) === reservation.tenant &&
      'lines' in quote &&
      Array.isArray(quote.lines),
  );
  const remaining = new Map<string, { sku: string; quantity: number }>();
  const seen = new Set<string>();
  for (const line of boundedList<unknown>(quote.lines, maxLines)) {
    requireValid(
      line && typeof line === 'object' && 'id' in line && 'kind' in line && 'quantity' in line,
    );
    const id = identifier(line.id);
    const kind = line.kind;
    const quantity = natural(line.quantity, 1);
    requireValid(!seen.has(id) && (kind === 'digital' || kind === 'physical'));
    seen.add(id);
    if (kind === 'physical') {
      requireValid('sku' in line);
      remaining.set(id, { sku: identifier(line.sku), quantity });
    }
  }
  requireValid(seen.size > 0);
  const locations = new Set<string>();
  for (const slice of boundedList(reservation.slices, maxSlices)) {
    requireValid(slice && typeof slice === 'object');
    const lineId = identifier(slice.lineId);
    const key = JSON.stringify([lineId, identifier(slice.location)]);
    requireValid(!locations.has(key));
    locations.add(key);
    const line = remaining.get(lineId);
    requireValid(line && line.sku === slice.sku);
    line.quantity = natural(line.quantity - natural(slice.quantity, 1));
  }
  requireValid([...remaining.values()].every((line) => line.quantity === 0));
}
