import { type Currency, type Money, money, nonnegative, saleCurrency } from '@commerceworker/money';
import type { DiscountAllocation, PromotionRule } from '@commerceworker/promotion';
import type { ShippingOffer } from '@commerceworker/shipping';
import type { TaxRate } from '@commerceworker/tax';
import {
  type Context,
  context,
  type Id,
  identifier,
  natural,
  requireValid,
  uniqueIndex,
} from '@commerceworker/util';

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
  /**
   * The shipping offer to charge, among those the provider returns for `service`. Defaults to the
   * offer whose ID equals `service`. Must be absent or null when `service` is null.
   */
  readonly offer?: string | null;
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
function record(value: unknown): asserts value is object {
  requireValid(value !== null && typeof value === 'object');
}
/** Validates a price request. Malformed input throws a CommerceError. */
export function validatePriceRequest(
  input: PriceRequest,
  maxLines = 100,
  maxQuantity = 9999,
): void {
  record(input);
  const { ctx, currency: code, priceList, at, lines } = input;
  context(ctx);
  saleCurrency(code);
  identifier(priceList);
  natural(at, 0);
  const index = uniqueIndex(
    lines,
    (l) => {
      record(l);
      return l.id;
    },
    maxLines,
  );
  requireValid(index.size > 0);
  for (const l of index.values()) {
    identifier(l.variantId);
    natural(l.quantity, 1, maxQuantity);
  }
}
/**
 * Recomputes quote totals from priced lines and freight, checking that gross equals unit times
 * quantity, net equals gross minus discount, and included tax fits within its line or freight
 * charge. Inconsistent input throws CommerceError('invalid'); mixed currencies throw
 * CurrencyMismatchError.
 */
export function totalQuote(
  lines: readonly PricedLine[],
  freight: FreightLine,
  maxLines = 100,
): QuoteTotals {
  record(freight);
  const { charge, included: freightIncluded, additional: freightAdditional } = freight;
  record(charge);
  const code = charge.currency;
  const shipping = nonnegative(charge, code).minor;
  let included = nonnegative(freightIncluded, code).minor,
    extra = nonnegative(freightAdditional, code).minor,
    gross = 0n,
    discount = 0n;
  requireValid(included <= shipping);
  const index = uniqueIndex(
    lines,
    (l) => {
      record(l);
      return l.id;
    },
    maxLines,
  );
  for (const l of index.values()) {
    const { gross: lineGross, discount: lineDiscount, net: lineNet, unit, quantity } = l;
    const { included: lineIncluded, additional: lineAdditional } = l;
    const base = nonnegative(lineGross, code).minor,
      off = nonnegative(lineDiscount, code).minor,
      net = nonnegative(lineNet, code).minor,
      inc = nonnegative(lineIncluded, code).minor;
    requireValid(
      base === nonnegative(unit, code).minor * BigInt(natural(quantity, 1)) &&
        net === base - off &&
        inc <= net,
    );
    gross += base;
    discount += off;
    included += inc;
    extra += nonnegative(lineAdditional, code).minor;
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
