import { type Currency, type Money, nonnegative } from '@commerce-primitives/money';
import {
  type Context,
  type Id,
  id,
  integer,
  requireValid,
  uniqueIndex,
} from '@commerce-primitives/util';
import { shipmentScope } from './shipment-scope.ts';
export interface ShippingLine {
  readonly id: string;
  readonly quantity: number;
  readonly weightGrams: number;
  readonly net: Money;
}
export interface ShippingRequest {
  readonly ctx: Context;
  readonly currency: Currency;
  readonly zone: string;
  readonly service: string;
  readonly at: number;
  readonly lines: readonly ShippingLine[];
}
export interface ShippingOffer {
  readonly id: string;
  readonly tenant: Id<'tenant'>;
  readonly zone: string;
  readonly revision: string;
  readonly expiresAt: number;
  readonly charge: Money;
  readonly taxClass: string;
}
export interface ShippingProvider {
  quote(input: ShippingRequest, signal: AbortSignal): Promise<readonly ShippingOffer[]>;
}
export function validateShipment(input: ShippingRequest, maxLines = 100, maxQuantity = 9999): void {
  shipmentScope(input, maxLines, maxQuantity);
}
export function selectOffer(
  offers: readonly ShippingOffer[],
  offerId: string,
  at: number,
  limit = 16,
): ShippingOffer {
  const selected = uniqueIndex(offers, (o) => o.id, limit).get(id(offerId));
  requireValid(selected);
  const expiresAt = integer(selected.expiresAt, 0);
  requireValid(integer(at, 0) < expiresAt);
  const charge = selected.charge;
  return {
    id: offerId,
    tenant: id(selected.tenant),
    zone: id(selected.zone),
    revision: id(selected.revision),
    expiresAt,
    charge: nonnegative(charge, charge.currency),
    taxClass: id(selected.taxClass),
  };
}
