import { type Money, nonnegative } from '@commerce-primitives/money';
import { boundedList, type Id, id, integer, requireValid } from '@commerce-primitives/util';
import { type FixtureLimits, FixtureTable } from '@commerce-primitives/util/testing';
import {
  type PriceBookQuote,
  type PriceRequest,
  type PricingProvider,
  validatePriceRequest,
} from '../src/index.ts';
export interface PriceEntry {
  readonly tenant: Id<'tenant'>;
  readonly priceList: string;
  readonly revision: string;
  readonly variantId: string;
  readonly minQuantity: number;
  readonly unit: Money;
  readonly expiresAt: number;
}
export class MemoryPriceBook extends FixtureTable<PriceEntry> implements PricingProvider {
  #lines: number;
  #quantity: number;
  constructor(
    rows: readonly PriceEntry[],
    options?: FixtureLimits & { readonly lines?: number; readonly quantity?: number },
  ) {
    const seen = new Set<string>();
    const quantity = integer(options?.quantity ?? 9999);
    super(
      rows,
      (r) => {
        const unit = r.unit;
        const entry: PriceEntry = {
          tenant: id(r.tenant),
          priceList: id(r.priceList),
          revision: id(r.revision),
          variantId: id(r.variantId),
          minQuantity: integer(r.minQuantity, 1, quantity),
          unit: nonnegative(unit, unit.currency),
          expiresAt: integer(r.expiresAt, 0),
        };
        const key = [
          entry.tenant,
          entry.priceList,
          entry.unit.currency,
          entry.variantId,
          entry.minQuantity,
        ].join('/');
        requireValid(!seen.has(key));
        seen.add(key);
        return entry;
      },
      options,
    );
    this.#lines = integer(options?.lines ?? 100);
    this.#quantity = quantity;
  }
  async quote(input: PriceRequest, signal: AbortSignal): Promise<PriceBookQuote> {
    const ctx = input.ctx;
    const tenant = ctx.tenant;
    const rows = this.rows(tenant, signal);
    const request: PriceRequest = {
      ctx: { tenant, correlation: ctx.correlation },
      priceList: input.priceList,
      currency: input.currency,
      at: input.at,
      lines: boundedList(input.lines, this.#lines).map(({ id, variantId, quantity }) => ({
        id,
        variantId,
        quantity,
      })),
    };
    validatePriceRequest(request, this.#lines, this.#quantity);
    const entries = new Map<string, PriceEntry[]>();
    for (const r of rows)
      if (
        r.priceList === request.priceList &&
        r.unit.currency === request.currency &&
        request.at < r.expiresAt
      ) {
        let group = entries.get(r.variantId);
        if (!group) {
          group = [];
          entries.set(r.variantId, group);
        }
        group.push(r);
      }
    let revision: string | undefined;
    let expiresAt = Number.MAX_SAFE_INTEGER;
    const lines = request.lines.map((l) => {
      let tier: PriceEntry | undefined;
      for (const r of entries.get(l.variantId) ?? [])
        if (r.minQuantity <= l.quantity && (!tier || r.minQuantity > tier.minQuantity)) tier = r;
      requireValid(tier);
      revision ??= tier.revision;
      requireValid(revision === tier.revision);
      expiresAt = Math.min(expiresAt, tier.expiresAt);
      return { id: l.id, variantId: l.variantId, quantity: l.quantity, unit: { ...tier.unit } };
    });
    return {
      tenant,
      priceList: request.priceList,
      currency: request.currency,
      revision: revision!,
      expiresAt,
      lines,
    };
  }
}
