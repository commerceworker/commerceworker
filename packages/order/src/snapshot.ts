import { commandDigest, encodeCanonicalJson } from '@commerceworker/events';
import { currency, encodeMoney, type Money, minorDigits, money } from '@commerceworker/money';
import { type Quote, totalQuote } from '@commerceworker/pricing';
import {
  boundedList,
  fields,
  identifier,
  natural,
  requireValid,
  uniqueIndex,
} from '@commerceworker/util';
import { orderReadCeilings } from './limits.ts';

function hash(s: string): string {
  requireValid(typeof s === 'string' && /^[a-f0-9]{64}$/.test(s));
  return s;
}
type MinorValues<T> = { readonly [K in keyof T]: T[K] extends Money ? string : T[K] };
export type ArchivedQuote = Readonly<
  Omit<Quote, 'lines' | 'discounts' | 'taxes' | 'freight' | 'totals' | 'tenant' | 'service'> & {
    tenant: string;
    lines: readonly MinorValues<Quote['lines'][number]>[];
    discounts: readonly MinorValues<Quote['discounts'][number]>[];
    taxes: readonly MinorValues<Quote['taxes'][number]>[];
    freight: MinorValues<Quote['freight']>;
    totals: MinorValues<Quote['totals']>;
    service: Readonly<{
      service?: string;
      id: string;
      revision: string;
      taxClass: string;
      expiresAt: number;
    }> | null;
  }
>;
const quoteKeys = [
  'schemaVersion',
  'currencyRevision',
  'minorDigits',
  'priceList',
  'taxPolicy',
  'zone',
  'tenant',
  'cartId',
  'cartVersion',
  'currency',
  'inputDigest',
  'digest',
  'expiresAt',
  'rulesRevision',
  'priceRevision',
  'taxRevision',
  'service',
  'lines',
  'discounts',
  'taxes',
  'freight',
  'totals',
] as const;
const lineKeys = [
  'id',
  'variantId',
  'quantity',
  'sku',
  'kind',
  'unit',
  'gross',
  'discount',
  'net',
  'included',
  'additional',
] as const;
const taxKeys = [
  'lineId',
  'component',
  'jurisdiction',
  'taxClass',
  'bps',
  'method',
  'rounding',
  'inclusion',
  'basis',
  'amount',
] as const;
const totalKeys = [
  'merchandise',
  'discount',
  'freight',
  'includedTax',
  'additionalTax',
  'payable',
] as const;
/**
 * Archives an engine-issued quote with monetary values as decimal minor-unit strings. Validates the
 * quote's shape and internal consistency; it does not prove the quote came from a `QuoteEngine`.
 * `maxAllocations` defaults to the read ceiling; `OrderService` passes its configured admission
 * limit, so only placement enforces it.
 */
export function archiveQuote(
  q: Quote,
  maxLines = 100,
  maxAllocations: number = orderReadCeilings.allocations,
): ArchivedQuote {
  fields(q, quoteKeys);
  requireValid(
    q.schemaVersion === 1 && q.minorDigits === minorDigits(q.currency, q.currencyRevision),
  );
  const amt = (m: Money) => {
    fields(m, ['minor', 'currency']);
    requireValid(m.currency === q.currency && m.minor >= 0n);
    return encodeMoney(m).minor;
  };
  const lines = boundedList(q.lines, maxLines).map((l) => {
    fields(l, lineKeys);
    requireValid(l.kind === 'physical' || l.kind === 'digital');
    return {
      id: identifier(l.id),
      variantId: identifier(l.variantId),
      sku: identifier(l.sku),
      kind: l.kind,
      quantity: natural(l.quantity, 1),
      unit: amt(l.unit),
      gross: amt(l.gross),
      discount: amt(l.discount),
      net: amt(l.net),
      included: amt(l.included),
      additional: amt(l.additional),
    };
  });
  const indexed = uniqueIndex(q.lines, (l) => l.id, maxLines);
  requireValid(indexed.size && !indexed.has('freight'));
  const sums = new Map<string, { discount: bigint; included: bigint; additional: bigint }>(
    [...indexed.keys(), 'freight'].map((k) => [k, { discount: 0n, included: 0n, additional: 0n }]),
  );
  const discounts = boundedList(q.discounts, maxAllocations).map((d) => {
    fields(d, ['ruleId', 'lineId', 'amount']);
    requireValid(indexed.has(d.lineId));
    const amount = amt(d.amount);
    sums.get(d.lineId)!.discount += BigInt(amount);
    return { ruleId: identifier(d.ruleId), lineId: d.lineId, amount };
  });
  fields(q.freight, ['charge', 'included', 'additional']);
  const freight = {
    charge: amt(q.freight.charge),
    included: amt(q.freight.included),
    additional: amt(q.freight.additional),
  };
  const offer = q.service;
  requireValid((offer !== null) === lines.some((l) => l.kind === 'physical'));
  if (offer !== null) {
    fields(offer, [
      'service',
      'id',
      'revision',
      'zone',
      'tenant',
      'expiresAt',
      'charge',
      'taxClass',
    ]);
    requireValid(
      offer.tenant === q.tenant &&
        offer.zone === q.zone &&
        amt(offer.charge) === freight.charge &&
        offer.expiresAt >= q.expiresAt,
    );
  } else requireValid(freight.charge === '0');
  const taxes = boundedList(q.taxes, maxAllocations).map((t) => {
    fields(t, taxKeys);
    const sum = sums.get(t.lineId);
    requireValid(
      sum &&
        (t.inclusion === 'included' || t.inclusion === 'additional') &&
        (t.method === 'line' || t.method === 'invoice') &&
        ['halfEven', 'halfAwayFromZero', 'ceil', 'floor', 'towardZero'].includes(t.rounding),
    );
    const amount = amt(t.amount),
      basis = amt(t.basis);
    requireValid(basis !== '0' || amount === '0');
    if (t.lineId === 'freight') {
      requireValid(offer && t.taxClass === offer.taxClass && basis === freight.charge);
    } else requireValid(basis === amt(indexed.get(t.lineId)!.net));
    sum[t.inclusion] += BigInt(amount);
    return {
      lineId: t.lineId,
      component: identifier(t.component),
      jurisdiction: identifier(t.jurisdiction),
      taxClass: identifier(t.taxClass),
      bps: natural(t.bps, 0, 10000),
      method: t.method,
      rounding: t.rounding,
      inclusion: t.inclusion,
      basis,
      amount,
    };
  });
  for (const l of [...lines, { ...freight, id: 'freight', discount: '0' }]) {
    const sum = sums.get(l.id)!;
    requireValid(
      sum.discount === BigInt(l.discount) &&
        sum.included === BigInt(l.included) &&
        sum.additional === BigInt(l.additional),
    );
  }
  const calculated = totalQuote(q.lines, q.freight, maxLines);
  fields(q.totals, totalKeys);
  const total = (key: keyof typeof calculated) => {
    const value = amt(q.totals[key]);
    requireValid(value === amt(calculated[key]));
    return value;
  };
  const totals = {
    merchandise: total('merchandise'),
    discount: total('discount'),
    freight: total('freight'),
    includedTax: total('includedTax'),
    additionalTax: total('additionalTax'),
    payable: total('payable'),
  };
  return {
    schemaVersion: 1 as const,
    currencyRevision: identifier(q.currencyRevision),
    minorDigits: q.minorDigits,
    currency: q.currency,
    priceList: identifier(q.priceList),
    taxPolicy: identifier(q.taxPolicy),
    zone: identifier(q.zone),
    tenant: identifier(q.tenant),
    cartId: identifier(q.cartId),
    cartVersion: natural(q.cartVersion),
    inputDigest: hash(q.inputDigest),
    digest: hash(q.digest),
    expiresAt: natural(q.expiresAt),
    rulesRevision: identifier(q.rulesRevision),
    priceRevision: identifier(q.priceRevision),
    taxRevision: identifier(q.taxRevision),
    lines,
    discounts,
    taxes,
    freight,
    totals,
    service: offer
      ? {
          id: identifier(offer.id),
          ...(offer.service === undefined ? {} : { service: identifier(offer.service) }),
          revision: identifier(offer.revision),
          taxClass: identifier(offer.taxClass),
          expiresAt: natural(offer.expiresAt),
        }
      : null,
  };
}
/** Digest of an archived quote at placement, bounded by the configured snapshot size. */
export function archiveDigest(
  quote: ArchivedQuote,
  signal: AbortSignal,
  maxBytes: number = orderReadCeilings.snapshotBytes,
): Promise<string> {
  return commandDigest(quote, signal, { bytes: maxBytes, items: 1 + maxBytes });
}
/**
 * Decodes a stored archived quote. Checks the schema version, every field and the same internal
 * consistency `archiveQuote` checks, then requires the stored value to equal the re-archived quote.
 * Limits default to the fixed read ceilings so history stays readable after a limit is lowered.
 */
export function readArchivedQuote(
  value: unknown,
  limits: Readonly<{ lines?: number; allocations?: number }> = {},
): ArchivedQuote {
  const maxLines = natural(limits.lines ?? orderReadCeilings.lines, 1);
  const maxAllocations = natural(limits.allocations ?? orderReadCeilings.allocations, 1);
  fields(value, quoteKeys);
  const v = { ...value };
  requireValid(v.schemaVersion === 1 && typeof v.currency === 'string');
  const code = currency(v.currency);
  const m = (minor: unknown): Money => {
    requireValid(typeof minor === 'string' && /^(0|[1-9][0-9]{0,23})$/.test(minor));
    return money(BigInt(minor), code);
  };
  const lines = boundedList(v.lines as unknown[], maxLines).map((l) => {
    fields(l, lineKeys);
    return {
      ...l,
      unit: m(l.unit),
      gross: m(l.gross),
      discount: m(l.discount),
      net: m(l.net),
      included: m(l.included),
      additional: m(l.additional),
    };
  });
  const discounts = boundedList(v.discounts as unknown[], maxAllocations).map((d) => {
    fields(d, ['ruleId', 'lineId', 'amount']);
    return { ...d, amount: m(d.amount) };
  });
  const taxes = boundedList(v.taxes as unknown[], maxAllocations).map((t) => {
    fields(t, taxKeys);
    return { ...t, basis: m(t.basis), amount: m(t.amount) };
  });
  const f = v.freight;
  fields(f, ['charge', 'included', 'additional']);
  const freight = { charge: m(f.charge), included: m(f.included), additional: m(f.additional) };
  const t = v.totals;
  fields(t, totalKeys);
  const totals = Object.fromEntries(totalKeys.map((k) => [k, m(t[k])]));
  const s = v.service;
  let service: unknown = null;
  if (s !== null) {
    fields(s, ['service', 'id', 'revision', 'taxClass', 'expiresAt']);
    service = { ...s, zone: v.zone, tenant: v.tenant, charge: freight.charge };
  }
  const quote = archiveQuote(
    { ...v, lines, discounts, taxes, freight, totals, service } as unknown as Quote,
    maxLines,
    maxAllocations,
  );
  // The archive is canonical: anything archiveQuote would not have produced is a tampered row.
  const bounds = {
    bytes: orderReadCeilings.snapshotBytes,
    items: 1 + orderReadCeilings.snapshotBytes,
  };
  requireValid(encodeCanonicalJson(quote, bounds) === encodeCanonicalJson(value, bounds));
  return quote;
}
