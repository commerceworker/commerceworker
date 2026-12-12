import {
  type Currency,
  currency,
  type Money,
  money,
  nonnegative,
} from '@commerce-primitives/money';
import type { DiscountAllocation, PromotionRule } from '@commerce-primitives/promotion';
import type { ShippingOffer } from '@commerce-primitives/shipping';
import type { TaxRate } from '@commerce-primitives/tax';
import {
  type Context,
  context,
  type Id,
  id,
  integer,
  requireValid,
  uniqueIndex,
} from '@commerce-primitives/util';

export {
  QuoteEngine,
  type QuoteEngineOptions,
  quoteDigest,
  quoteRequestDigest,
} from './quote-engine.ts';
export interface PurchaseLine {
  readonly id: string;
  readonly variantId: string;
  readonly quantity: number;
}
export interface PriceRequest {
  readonly ctx: Context;
  readonly currency: Currency;
  readonly priceList: string;
  readonly at: number;
  readonly lines: readonly PurchaseLine[];
}
export interface PriceBookQuote {
  readonly tenant: Id<'tenant'>;
  readonly priceList: string;
  readonly currency: Currency;
  readonly revision: string;
  readonly expiresAt: number;
  readonly lines: readonly {
    readonly id: string;
    readonly variantId: string;
    readonly quantity: number;
    readonly unit: Money;
  }[];
}
export interface PricingProvider {
  quote(input: PriceRequest, signal: AbortSignal): Promise<PriceBookQuote>;
}
export interface QuoteRequest extends Omit<PriceRequest, 'at'> {
  readonly cartId: string;
  readonly cartVersion: number;
  readonly rulesRevision: string;
  readonly rules: readonly PromotionRule[];
  readonly zone: string;
  readonly service: string | null;
  readonly taxPolicy: string;
}
export interface PricedLine extends PurchaseLine {
  readonly sku: string;
  readonly kind: 'physical' | 'digital';
  readonly unit: Money;
  readonly gross: Money;
  readonly discount: Money;
  readonly net: Money;
  readonly included: Money;
  readonly additional: Money;
}
export interface FreightLine {
  readonly charge: Money;
  readonly included: Money;
  readonly additional: Money;
}
export interface QuoteTotals {
  readonly merchandise: Money;
  readonly discount: Money;
  readonly freight: Money;
  readonly includedTax: Money;
  readonly additionalTax: Money;
  readonly payable: Money;
}
export interface TaxDetail extends TaxRate {
  readonly lineId: string;
  readonly basis: Money;
  readonly amount: Money;
}
export interface Quote {
  readonly schemaVersion: 1;
  readonly currencyRevision: string;
  readonly minorDigits: number;
  readonly priceList: string;
  readonly taxPolicy: string;
  readonly zone: string;
  readonly tenant: Id<'tenant'>;
  readonly cartId: string;
  readonly cartVersion: number;
  readonly currency: Currency;
  readonly inputDigest: string;
  readonly digest: string;
  readonly expiresAt: number;
  readonly rulesRevision: string;
  readonly priceRevision: string;
  readonly taxRevision: string;
  readonly service: ShippingOffer | null;
  readonly lines: readonly PricedLine[];
  readonly discounts: DiscountAllocation['applied'];
  readonly taxes: readonly TaxDetail[];
  readonly freight: FreightLine;
  readonly totals: QuoteTotals;
}
export function validatePriceRequest(
  input: PriceRequest,
  maxLines = 100,
  maxQuantity = 9999,
): void {
  context(input.ctx);
  currency(input.currency);
  id(input.priceList);
  integer(input.at, 0);
  uniqueIndex(input.lines, (l) => l.id, maxLines);
  requireValid(input.lines.length > 0);
  for (const l of input.lines) {
    id(l.variantId);
    integer(l.quantity, 1, maxQuantity);
  }
}
export function totalQuote(
  lines: readonly PricedLine[],
  freight: FreightLine,
  maxLines = 100,
): QuoteTotals {
  uniqueIndex(lines, (l) => l.id, maxLines);
  const code = freight.charge.currency;
  const shipping = nonnegative(freight.charge, code).minor;
  let included = nonnegative(freight.included, code).minor,
    extra = nonnegative(freight.additional, code).minor,
    gross = 0n,
    discount = 0n;
  requireValid(included <= shipping);
  for (const l of lines) {
    const base = nonnegative(l.gross, code).minor,
      off = nonnegative(l.discount, code).minor,
      net = nonnegative(l.net, code).minor,
      inc = nonnegative(l.included, code).minor;
    requireValid(
      base === nonnegative(l.unit, code).minor * BigInt(integer(l.quantity)) &&
        net === base - off &&
        inc <= net,
    );
    gross += base;
    discount += off;
    included += inc;
    extra += nonnegative(l.additional, code).minor;
  }
  return {
    merchandise: money(gross, code),
    discount: money(discount, code),
    freight: money(shipping, code),
    includedTax: money(included, code),
    additionalTax: money(extra, code),
    payable: money(gross - discount + shipping + extra, code),
  };
}

export { QuoteExpiredError } from './quote-expired-error.ts';

export { normalizeRequest as normalizeQuoteRequest } from './quote-input.ts';
