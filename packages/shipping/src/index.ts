import { type Currency, type Money, nonnegative } from '@commerceworker/money';
import {
  type Context,
  type Id,
  identifier,
  natural,
  requireValid,
  uniqueIndex,
} from '@commerceworker/util';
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
  /** Legacy single-offer rates use their ID as service. */
  readonly service?: string;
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
/** Validates a shipping request. Malformed input throws a CommerceError. */
export function validateShipment(input: ShippingRequest, maxLines = 100, maxQuantity = 9999): void {
  shipmentScope(input, maxLines, maxQuantity);
}
/**
 * Selects the live offer with the given ID from a provider response of at most `limit` offers.
 * An offer is live while `at` is before its `expiresAt`. Reads each offer field once and returns
 * the validated copy. A malformed, duplicate, unknown or expired offer throws
 * CommerceError('invalid'); a longer response throws CapacityError.
 */
export function selectOffer(
  offers: readonly ShippingOffer[],
  offerId: string,
  at: number,
  limit = 16,
): ShippingOffer {
  const wanted = identifier(offerId);
  const now = natural(at, 0);
  const selected = uniqueIndex(
    offers,
    (o) => {
      requireValid(o !== null && typeof o === 'object');
      return o.id;
    },
    limit,
  ).get(wanted);
  requireValid(selected);
  const { tenant, zone, revision, expiresAt: deadline, charge, taxClass } = selected;
  const expiresAt = natural(deadline, 0);
  requireValid(now < expiresAt);
  requireValid(charge !== null && typeof charge === 'object');
  return {
    id: wanted,
    ...(selected.service === undefined ? {} : { service: identifier(selected.service) }),
    tenant: identifier(tenant) as Id<'tenant'>,
    zone: identifier(zone),
    revision: identifier(revision),
    expiresAt,
    charge: nonnegative(charge, charge.currency),
    taxClass: identifier(taxClass),
  };
}
