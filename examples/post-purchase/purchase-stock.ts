import {
  type Reservation,
  verifyPurchaseStock as verifyStock,
} from '@commerce-primitives/inventory';

export function verifyPurchaseStock(quote: unknown, reservation: Reservation): void {
  verifyStock(quote, reservation, 100, Math.max(1, reservation.slices.length));
}
