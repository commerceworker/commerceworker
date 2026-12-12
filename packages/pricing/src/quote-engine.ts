import { type CatalogReader, resolveVariants } from '@commerce-primitives/catalog';
import {
  currencyRevision,
  type Money,
  minorDigits,
  money,
  nonnegative,
} from '@commerce-primitives/money';
import { applyPromotions } from '@commerce-primitives/promotion';
import {
  type ShippingOffer,
  type ShippingProvider,
  selectOffer,
} from '@commerce-primitives/shipping';
import { apportionTax, type TaxLine, type TaxProvider } from '@commerce-primitives/tax';
import {
  boundedList,
  type Clock,
  CommerceError,
  checkAbort,
  id,
  integer,
  requireValid,
  safeDiagnostic,
  TimedOperation,
  uniqueIndex,
} from '@commerce-primitives/util';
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
export function quoteDigest(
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
      policy,
      rulesRevision,
      rules,
      lines,
    },
    signal,
  );
}
export function quoteRequestDigest(
  request: QuoteRequest,
  signal: AbortSignal,
  maxLines = 100,
  maxRules = 32,
  maxQuantity = 9999,
): Promise<string> {
  checkAbort(signal);
  return normalizedRequestDigest(
    normalizeRequest(request, maxLines, maxRules, maxQuantity),
    signal,
  );
}
export class QuoteEngine {
  #o: QuoteEngineOptions;
  #lines: number;
  #rules: number;
  #quantity: number;
  #offers: number;
  #components: number;
  #ttl: number;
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
    );
    this.#lines = integer(o.maxLines ?? 100);
    this.#rules = integer(o.maxRules ?? 32);
    this.#quantity = integer(o.maxQuantity ?? 9999);
    this.#offers = integer(o.maxOffers ?? 16);
    this.#components = integer(o.maxComponents ?? 8);
    this.#ttl = integer(o.ttlMs ?? 300000);
  }
  async quote(input: QuoteRequest, signal: AbortSignal): Promise<Quote> {
    checkAbort(signal);
    let snapshot: QuoteRequest;
    try {
      snapshot = normalizeRequest(input, this.#lines, this.#rules, this.#quantity);
    } catch (error) {
      throw new CommerceError(safeDiagnostic(error).code, { cause: error });
    }
    return this.#limit.run(snapshot, signal);
  }
  async #quote(input: QuoteRequest, signal: AbortSignal): Promise<Quote> {
    checkAbort(signal);
    const at = integer(this.#o.clock.now(), 0);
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
    } = input;
    const inputDigest = await normalizedRequestDigest(input, signal);
    const ids = [...new Set(lines.map((l) => l.variantId))];
    const catalog = resolveVariants(
      await this.#call((s) => this.#o.catalog.variants(freeze(ctx), freeze(ids), s), signal),
      ids,
      this.#lines,
    );
    checkAbort(signal);
    const variants = new Map(
      catalog.map((v) => {
        requireValid(v.tenant === ctx.tenant);
        return [v.id, v];
      }),
    );
    const price = await this.#call(
      (s) => this.#o.prices.quote(freeze({ ctx, currency: code, priceList, at, lines }), s),
      signal,
    );
    checkAbort(signal);
    requireValid(
      price.tenant === ctx.tenant && price.priceList === priceList && price.currency === code,
    );
    const priceRevision = id(price.revision);
    let expiresAt = Math.min(integer(at + this.#ttl), integer(price.expiresAt, 0));
    for (const r of rules) {
      if (r.startsAt > at) expiresAt = Math.min(expiresAt, r.startsAt);
      if (r.endsAt > at) expiresAt = Math.min(expiresAt, r.endsAt);
    }
    if (expiresAt <= at) throw new QuoteExpiredError();
    const prices = uniqueIndex(price.lines, (l) => l.id, this.#lines);
    requireValid(prices.size === lines.length);
    const gross = lines.map((l) => {
      const p = prices.get(l.id);
      requireValid(p && p.variantId === l.variantId && p.quantity === l.quantity);
      const unit = nonnegative(p.unit, code);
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
        const { tenant, zone: offerZone } = o;
        requireValid(tenant === ctx.tenant && offerZone === zone);
        return {
          id: o.id,
          tenant,
          zone: offerZone,
          revision: o.revision,
          expiresAt: o.expiresAt,
          charge: nonnegative(o.charge, code),
          taxClass: o.taxClass,
        };
      });
      offer = selectOffer(scoped, service, at, this.#offers);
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
    requireValid(tax.tenant === ctx.tenant && tax.policy === policy);
    const taxRevision = id(tax.revision);
    expiresAt = Math.min(expiresAt, integer(tax.expiresAt, 0));
    const bases = uniqueIndex(taxLines, (l) => l.id, this.#lines + 1);
    function verifiedLine(l: TaxLine): TaxLine {
      const expected = bases.get(l.id);
      requireValid(
        expected &&
          expected.taxClass === l.taxClass &&
          nonnegative(l.basis, code).minor === expected.basis.minor,
      );
      return expected;
    }
    const echoed = boundedList(tax.lines, this.#lines + 1).map(verifiedLine);
    requireValid(uniqueIndex(echoed, (l) => l.id, this.#lines + 1).size === bases.size);
    const amounts = new Map<string, { included: bigint; additional: bigint; count: number }>();
    const taxes: TaxDetail[] = [];
    const buckets = new Set<string>();
    for (const source of boundedList(tax.buckets, bases.size * this.#components)) {
      const { amounts: providerAmounts } = source;
      const bucket = {
        jurisdiction: id(source.jurisdiction),
        component: id(source.component),
        taxClass: id(source.taxClass),
        inclusion: source.inclusion,
        method: source.method,
        rounding: source.rounding,
        bps: source.bps,
        total: nonnegative(source.total, code),
        lines: boundedList(source.lines, this.#lines + 1).map(verifiedLine),
        ...(providerAmounts === undefined ? {} : { amounts: providerAmounts }),
      };
      const key = [bucket.jurisdiction, bucket.component, bucket.taxClass].join('/');
      requireValid(!buckets.has(key));
      buckets.add(key);
      for (const l of bucket.lines) {
        const current = amounts.get(l.id) ?? { included: 0n, additional: 0n, count: 0 };
        requireValid(++current.count <= this.#components);
        amounts.set(l.id, current);
      }
      for (const part of apportionTax(bucket, bucket.rounding, this.#lines + 1)) {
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
