import { nonnegative } from '@commerce-primitives/money';
import { boundedList, checkAbort, id, integer, requireValid } from '@commerce-primitives/util';
import { type FixtureLimits, FixtureTable } from '@commerce-primitives/util/testing';
import type { ShippingOffer, ShippingProvider, ShippingRequest } from '../src/index.ts';
import { shipmentScope } from '../src/shipment-scope.ts';
export class MemoryShippingTable extends FixtureTable<ShippingOffer> implements ShippingProvider {
  #offers: number;
  #lines: number;
  #quantity: number;
  constructor(
    rows: readonly ShippingOffer[],
    options?: FixtureLimits & {
      readonly offers?: number;
      readonly lines?: number;
      readonly quantity?: number;
    },
  ) {
    const seen = new Set<string>();
    super(
      rows,
      (r) => {
        const charge = r.charge;
        const offer: ShippingOffer = {
          id: id(r.id),
          tenant: id(r.tenant),
          zone: id(r.zone),
          expiresAt: integer(r.expiresAt, 0),
          revision: id(r.revision),
          charge: nonnegative(charge, charge.currency),
          taxClass: id(r.taxClass),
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
  async quote(input: ShippingRequest, signal: AbortSignal): Promise<readonly ShippingOffer[]> {
    checkAbort(signal);
    const scope = shipmentScope(input, this.#lines, this.#quantity);
    const rows = this.rows(scope.tenant, signal);
    if (!scope.lineCount) return [];
    const offers = rows.filter(
      (r) =>
        r.zone === scope.zone &&
        r.charge.currency === scope.currency &&
        r.expiresAt > scope.at &&
        r.id === scope.service,
    );
    return structuredClone(boundedList(offers, this.#offers));
  }
}
