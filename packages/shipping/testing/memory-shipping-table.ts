import { nonnegative } from '@commerceworker/money';
import { boundedList, checkAbort, id, integer, requireValid } from '@commerceworker/util';
import { type FixtureLimits, FixtureTable } from '@commerceworker/util/testing';
import type { ShippingOffer, ShippingProvider, ShippingRequest } from '../src/index.ts';
import { shipmentScope } from '../src/shipment-scope.ts';

/** A fixture offer and the service it is offered for. The service defaults to the offer ID. */
export interface ShippingRate extends ShippingOffer {
  readonly service?: string;
}
interface StoredRate extends ShippingOffer {
  readonly service: string;
}
export class MemoryShippingTable extends FixtureTable<StoredRate> implements ShippingProvider {
  #offers: number;
  #lines: number;
  #quantity: number;
  constructor(
    rows: readonly ShippingRate[],
    options?: FixtureLimits & {
      readonly offers?: number;
      readonly lines?: number;
      readonly quantity?: number;
    },
  ) {
    const seen = new Set<string>();
    super(
      rows as readonly StoredRate[],
      (r) => {
        // Read each field once, then validate and store the copies.
        const { id: offerId, tenant, zone, expiresAt, revision, charge, taxClass, service } = r;
        const code = charge.currency;
        const validId = id(offerId);
        const offer: StoredRate = {
          id: validId,
          tenant: id<'tenant'>(tenant),
          zone: id(zone),
          expiresAt: integer(expiresAt, 0),
          revision: id(revision),
          charge: nonnegative(charge, code),
          taxClass: id(taxClass),
          service: service === undefined ? validId : id(service),
        };
        const key = [offer.tenant, offer.zone, offer.charge.currency, offer.id].join('/');
        requireValid(!seen.has(key));
        seen.add(key);
        return offer;
      },
      options,
    );
    this.#offers = integer(options?.offers ?? 16);
    this.#lines = integer(options?.lines ?? 100);
    this.#quantity = integer(options?.quantity ?? 9999);
  }
  /**
   * Returns every live offer for the requested tenant, zone, currency and service, ordered by
   * offer ID. A match of more than the `offers` limit is refused with CapacityError.
   */
  async quote(input: ShippingRequest, signal: AbortSignal): Promise<readonly ShippingOffer[]> {
    checkAbort(signal);
    const scope = shipmentScope(input, this.#lines, this.#quantity);
    const rows = this.rows(scope.tenant, signal);
    if (!scope.lineCount) return [];
    const offers = rows
      .filter(
        (r) =>
          r.zone === scope.zone &&
          r.charge.currency === scope.currency &&
          r.expiresAt > scope.at &&
          r.service === scope.service,
      )
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return boundedList(offers, this.#offers).map(({ service: _, ...offer }) =>
      structuredClone(offer),
    );
  }
}
