import { type CatalogReader, resolveVariants } from '@commerceworker/catalog';
import {
  currencyRevision,
  type Money,
  minorDigits,
  money,
  nonnegative,
} from '@commerceworker/money';
import { applyPromotions } from '@commerceworker/promotion';
import { type ShippingOffer, type ShippingProvider, selectOffer } from '@commerceworker/shipping';
import { apportionTax, maxTaxTolerance, type TaxLine, type TaxProvider } from '@commerceworker/tax';
import {
  boundedList,
  type Clock,
  CommerceError,
  checkAbort,
  identifier,
  integer,
  natural,
  requireValid,
  safeDiagnostic,
  TimedOperation,
  uniqueIndex,
} from '@commerceworker/util';
import {
  type PricingProvider,
  type Quote,
  type QuoteRequest,
  type TaxDetail,
  totalQuote,
} from './index.ts';
import { QuoteExpiredError } from './quote-expired-error.ts';
import { normalizeRequest } from './quote-input.ts';
export interface QuoteEngineOptions {
  readonly catalog: CatalogReader;
  readonly prices: PricingProvider;
  readonly tax: TaxProvider;
  readonly shipping: ShippingProvider;
  readonly clock: Clock;
  readonly maxLines?: number;
  readonly maxRules?: number;
  readonly maxQuantity?: number;
  readonly maxOffers?: number;
  readonly maxComponents?: number;
  readonly ttlMs?: number;
  readonly providerTimeoutMs?: number;
  readonly timeoutMs?: number;
  readonly maxConcurrent?: number;
  /**
   * Largest accepted difference, in minor units, between a provider's tax amount and its stated
   * rate applied to the basis: per line for line-rounded buckets, per bucket for invoice-rounded
   * ones. Default 1, at most 100.
   */
  readonly taxTolerance?: number;
}
function record(value: unknown): asserts value is object {
  requireValid(value !== null && typeof value === 'object');
}
/** Normalizes untrusted request input. Every refusal is a CommerceError, usually 'invalid'. */
function normalizeInput(
  request: QuoteRequest,
  maxLines: number,
  maxRules: number,
  maxQuantity: number,
): QuoteRequest {
  try {
    return normalizeRequest(request, maxLines, maxRules, maxQuantity);
  } catch (error) {
    throw error instanceof CommerceError ? error : new CommerceError('invalid', { cause: error });
  }
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
  return value;
}
async function digest(value: unknown, signal: AbortSignal): Promise<string> {
  const wire = JSON.stringify(value, (_, v: unknown) => (typeof v === 'bigint' ? String(v) : v));
  return hashBytes(new TextEncoder().encode(wire), signal);
}
async function hashBytes(bytes: Uint8Array<ArrayBuffer>, signal: AbortSignal): Promise<string> {
  checkAbort(signal);
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  checkAbort(signal);
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('');
}
export async function quoteDigest(
  wire: string,
  signal: AbortSignal,
  maxBytes = 1048576,
): Promise<string> {
  checkAbort(signal);
  requireValid(typeof wire === 'string' && wire.length <= integer(maxBytes));
  const bytes = new TextEncoder().encode(wire);
  requireValid(bytes.length <= maxBytes);
  return hashBytes(bytes, signal);
}
function normalizedRequestDigest(input: QuoteRequest, signal: AbortSignal): Promise<string> {
  const {
    ctx,
    cartId,
    cartVersion,
    currency: code,
    priceList,
    zone,
    service,
    offer,
    taxPolicy: policy,
    rulesRevision,
    rules,
    lines,
  } = input;
  return digest(
    {
      tenant: ctx.tenant,
      cartId,
      cartVersion,
      code,
      priceList,
      zone,
      service,
      ...(offer !== undefined ? { offer } : {}),
      policy,
      rulesRevision,
      rules,
      lines,
    },
    signal,
  );
}
export async function quoteRequestDigest(
  request: QuoteRequest,
  signal: AbortSignal,
  maxLines = 100,
  maxRules = 32,
  maxQuantity = 9999,
): Promise<string> {
  checkAbort(signal);
  return normalizedRequestDigest(normalizeInput(request, maxLines, maxRules, maxQuantity), signal);
}
export class QuoteEngine {
  #o: QuoteEngineOptions;
  #lines: number;
  #rules: number;
  #quantity: number;
  #offers: number;
  #components: number;
  #ttl: number;
  #taxTolerance: number;
  #limit: TimedOperation<QuoteRequest, Quote>;
  #provider: TimedOperation<(signal: AbortSignal) => Promise<unknown>, unknown>;
  async #call<T>(call: (signal: AbortSignal) => Promise<T>, signal: AbortSignal): Promise<T> {
    try {
      return (await this.#provider.run(call, signal)) as T;
    } catch (error) {
      checkAbort(signal);
      throw new CommerceError(safeDiagnostic(error).code, { cause: error });
    }
  }
  async close(signal?: AbortSignal): Promise<void> {
    await Promise.all([this.#limit.close(signal), this.#provider.close(signal)]);
  }
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  constructor(o: QuoteEngineOptions) {
    if (
      typeof o?.catalog?.variants !== 'function' ||
      typeof o.prices?.quote !== 'function' ||
      typeof o.tax?.quote !== 'function' ||
      typeof o.shipping?.quote !== 'function' ||
      typeof o.clock?.now !== 'function'
    )
      throw new TypeError('Invalid quote dependencies');
    this.#o = { ...o };
    this.#provider = new TimedOperation(
      { run: (call, s) => call(s) },
      o.clock,
      o.providerTimeoutMs ?? 5000,
      o.maxConcurrent ?? 16,
    );
    this.#limit = new TimedOperation(
      { run: (input, s) => this.#quote(input, s) },
      o.clock,
      o.timeoutMs ?? 15000,
      o.maxConcurrent ?? 16,
      (error) =>
        error instanceof CommerceError ? error : new CommerceError('internal', { cause: error }),
    );
    this.#lines = integer(o.maxLines ?? 100, 1, 10000);
    this.#rules = integer(o.maxRules ?? 32, 1, 1000);
    this.#quantity = integer(o.maxQuantity ?? 9999, 1, 1_000_000_000);
    this.#offers = integer(o.maxOffers ?? 16, 1, 1000);
    this.#components = integer(o.maxComponents ?? 8, 1, 64);
    this.#ttl = integer(o.ttlMs ?? 300000, 1, 31 * 24 * 3600 * 1000);
    this.#taxTolerance = integer(o.taxTolerance ?? 1, 0, maxTaxTolerance);
  }
  async quote(input: QuoteRequest, signal: AbortSignal): Promise<Quote> {
    checkAbort(signal);
    const snapshot = normalizeInput(input, this.#lines, this.#rules, this.#quantity);
    return this.#limit.run(snapshot, signal);
  }
  async #quote(input: QuoteRequest, signal: AbortSignal): Promise<Quote> {
    checkAbort(signal);
    const at = natural(this.#o.clock.now(), 0);
    const {
      ctx,
      currency: code,
      lines,
      rules,
      cartId,
      cartVersion,
      rulesRevision,
      priceList,
      zone,
      taxPolicy: policy,
      service,
      offer: chosen,
    } = input;
    const inputDigest = await normalizedRequestDigest(input, signal);
    const ids = [...new Set(lines.map((l) => l.variantId))];
    const catalog = resolveVariants(
      await this.#call((s) => this.#o.catalog.variants(freeze(ctx), freeze(ids), s), signal),
      ids,
      ctx.tenant,
      this.#lines,
    );
    checkAbort(signal);
    const variants = new Map(catalog.map((v) => [v.id, v]));
    const price = await this.#call(
      (s) => this.#o.prices.quote(freeze({ ctx, currency: code, priceList, at, lines }), s),
      signal,
    );
    checkAbort(signal);
    record(price);
    const {
      tenant: priceTenant,
      priceList: pricedList,
      currency: pricedCurrency,
      revision: pricedRevision,
      expiresAt: priceExpiry,
      lines: pricedLines,
    } = price;
    requireValid(priceTenant === ctx.tenant && pricedList === priceList && pricedCurrency === code);
    const priceRevision = identifier(pricedRevision);
    let expiresAt = Math.min(natural(at + this.#ttl, 1), natural(priceExpiry, 0));
    for (const r of rules) {
      if (r.startsAt > at) expiresAt = Math.min(expiresAt, r.startsAt);
      if (r.endsAt > at) expiresAt = Math.min(expiresAt, r.endsAt);
    }
    if (expiresAt <= at) throw new QuoteExpiredError();
    const prices = uniqueIndex(
      pricedLines,
      (l) => {
        record(l);
        return l.id;
      },
      this.#lines,
    );
    requireValid(prices.size === lines.length);
    const gross = lines.map((l) => {
      const p = prices.get(l.id);
      requireValid(p);
      const { variantId, quantity, unit: pricedUnit } = p;
      requireValid(variantId === l.variantId && quantity === l.quantity);
      record(pricedUnit);
      const unit = nonnegative(pricedUnit, code);
      const v = variants.get(l.variantId)!;
      return {
        ...l,
        sku: v.sku,
        kind: v.kind,
        unit,
        gross: money(unit.minor * BigInt(l.quantity), code),
      };
    });
    const { applied, lines: discounts } = applyPromotions(gross, rules, at, {
      lines: this.#lines,
      rules: this.#rules,
    });
    const discounted = gross.map((l, i) => ({
      ...l,
      discount: discounts[i]!.discount,
      net: money(l.gross.minor - discounts[i]!.discount.minor, code),
    }));
    const physical = discounted
      .filter((l) => l.kind === 'physical')
      .map((l) => ({
        id: l.id,
        quantity: l.quantity,
        weightGrams: variants.get(l.variantId)!.weightGrams,
        net: l.net,
      }));
    let offer: ShippingOffer | null = null;
    if (physical.length) {
      requireValid(service);
      const offers = await this.#call(
        (s) =>
          this.#o.shipping.quote(
            freeze({ ctx, zone, currency: code, at, lines: physical, service }),
            s,
          ),
        signal,
      );
      checkAbort(signal);
      const scoped = boundedList(offers, this.#offers).map((o) => {
        record(o);
        const {
          id: offerId,
          service: offerService,
          tenant,
          zone: offerZone,
          revision,
          expiresAt: offerExpiry,
          charge,
          taxClass,
        } = o;
        requireValid(
          tenant === ctx.tenant &&
            offerZone === zone &&
            (offerService === undefined ? offerId : offerService) === service,
        );
        record(charge);
        return {
          id: offerId,
          service,
          tenant,
          zone: offerZone,
          revision,
          expiresAt: offerExpiry,
          charge: nonnegative(charge, code),
          taxClass,
        };
      });
      offer = selectOffer(scoped, chosen ?? service, at, this.#offers);
      expiresAt = Math.min(expiresAt, offer.expiresAt);
    } else requireValid(service === null);
    const taxLines: TaxLine[] = discounted.map((l) => ({
      id: l.id,
      taxClass: variants.get(l.variantId)!.taxClass,
      basis: l.net,
    }));
    const zero = money(0n, code);
    if (offer) taxLines.push({ id: 'freight', taxClass: offer.taxClass, basis: offer.charge });
    const tax = await this.#call(
      (s) =>
        this.#o.tax.quote(
          freeze({ ctx, currency: code, zone, service, policy, at, lines: taxLines }),
          s,
        ),
      signal,
    );
    checkAbort(signal);
    record(tax);
    const {
      tenant: taxTenant,
      policy: taxPolicy,
      revision: taxedRevision,
      expiresAt: taxExpiry,
      lines: echoedLines,
      buckets: taxBuckets,
    } = tax;
    requireValid(
      taxTenant === ctx.tenant &&
        taxPolicy === policy &&
        tax.zone === zone &&
        tax.service === service,
    );
    const taxRevision = identifier(taxedRevision);
    expiresAt = Math.min(expiresAt, natural(taxExpiry, 0));
    const bases = uniqueIndex(taxLines, (l) => l.id, this.#lines + 1);
    function verifiedLine(l: TaxLine): TaxLine {
      record(l);
      const { id: lineId, taxClass, basis } = l;
      const expected = typeof lineId === 'string' ? bases.get(lineId) : undefined;
      record(basis);
      requireValid(
        expected &&
          expected.taxClass === taxClass &&
          nonnegative(basis, code).minor === expected.basis.minor,
      );
      return expected;
    }
    const echoed = boundedList(echoedLines, this.#lines + 1).map(verifiedLine);
    requireValid(uniqueIndex(echoed, (l) => l.id, this.#lines + 1).size === bases.size);
    // Copy each provider bucket once. Amounts are copied and checked by apportionTax.
    let remainingTaxLines = bases.size * this.#components;
    const copies = boundedList(taxBuckets, bases.size * this.#components).map((source) => {
      record(source);
      const {
        jurisdiction,
        component,
        taxClass,
        inclusion,
        method,
        rounding,
        bps,
        total,
        lines: bucketLines,
        amounts: providerAmounts,
      } = source;
      requireValid(inclusion === 'included' || inclusion === 'additional');
      record(total);
      requireValid(Array.isArray(bucketLines) && bucketLines.length <= remainingTaxLines);
      remainingTaxLines -= bucketLines.length;
      return {
        jurisdiction: identifier(jurisdiction),
        component: identifier(component),
        taxClass: identifier(taxClass),
        inclusion,
        method,
        rounding,
        bps: natural(bps, 0, 10000),
        total: nonnegative(total, code),
        lines: boundedList(bucketLines, this.#lines + 1).map(verifiedLine),
        ...(providerAmounts === undefined ? {} : { amounts: providerAmounts }),
      };
    });
    // Rates apply to the pre-tax base: each line’s combined included rate sets its divisor.
    const includedBps = new Map<string, number>();
    for (const b of copies)
      if (b.inclusion === 'included')
        for (const l of b.lines) includedBps.set(l.id, (includedBps.get(l.id) ?? 0) + b.bps);
    const amounts = new Map<string, { included: bigint; additional: bigint; count: number }>();
    const taxes: TaxDetail[] = [];
    const buckets = new Set<string>();
    const covered = new Set<string>();
    for (const bucket of copies) {
      const key = [bucket.jurisdiction, bucket.component, bucket.taxClass, bucket.bps].join('/');
      requireValid(!buckets.has(key));
      buckets.add(key);
      for (const l of bucket.lines) {
        const coverage = [bucket.jurisdiction, bucket.component, l.id].join('/');
        requireValid(!covered.has(coverage));
        covered.add(coverage);
        const current = amounts.get(l.id) ?? { included: 0n, additional: 0n, count: 0 };
        requireValid(++current.count <= this.#components);
        amounts.set(l.id, current);
      }
      const rates = new Set(bucket.lines.map((l) => includedBps.get(l.id) ?? 0));
      requireValid(rates.size === 1);
      const parts = apportionTax(bucket, bucket.rounding, this.#lines + 1, {
        includedBps: includedBps.get(bucket.lines[0]!.id) ?? 0,
        tolerance: this.#taxTolerance,
      });
      for (const part of parts) {
        amounts.get(part.id)![bucket.inclusion] += part.amount.minor;
        taxes.push({
          lineId: part.id,
          basis: bases.get(part.id)!.basis,
          amount: part.amount,
          component: bucket.component,
          jurisdiction: bucket.jurisdiction,
          taxClass: bucket.taxClass,
          bps: bucket.bps,
          method: bucket.method,
          rounding: bucket.rounding,
          inclusion: bucket.inclusion,
        });
      }
    }
    function taxFor(k: string): { included: Money; additional: Money } {
      const v = amounts.get(k);
      return {
        included: money(v?.included ?? 0n, code),
        additional: money(v?.additional ?? 0n, code),
      };
    }
    const priced = discounted.map((l) => ({ ...l, ...taxFor(l.id) }));
    const freight = { charge: offer?.charge ?? zero, ...taxFor('freight') };
    const snapshot = {
      schemaVersion: 1 as const,
      currencyRevision,
      minorDigits: minorDigits(code),
      priceList,
      taxPolicy: policy,
      zone,
      tenant: ctx.tenant,
      cartId,
      cartVersion,
      currency: code,
      inputDigest,
      expiresAt,
      rulesRevision,
      priceRevision,
      taxRevision,
      service: offer,
      lines: priced,
      discounts: applied,
      taxes,
      freight,
      totals: totalQuote(priced, freight, this.#lines),
    };
    const signature = await digest(snapshot, signal);
    if (this.#o.clock.now() >= expiresAt) throw new QuoteExpiredError();
    return freeze({ ...snapshot, digest: signature });
  }
}
