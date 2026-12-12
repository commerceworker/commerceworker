import { encodeMoney, type Money, minorDigits } from '@commerce-primitives/money';
import { type Quote, totalQuote } from '@commerce-primitives/pricing';
import {
  boundedList,
  fields,
  identifier,
  natural,
  requireValid,
  uniqueIndex,
} from '@commerce-primitives/util';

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
    service: Readonly<{ id: string; revision: string; taxClass: string; expiresAt: number }> | null;
  }
>;
export function archiveQuote(q: Quote, maxLines = 100, maxAllocations = 4096): ArchivedQuote {
  fields(q, [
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
  ]);
  requireValid(q.schemaVersion === 1 && q.minorDigits === minorDigits(q.currency));
  const amt = (m: Money) => {
    fields(m, ['minor', 'currency']);
    requireValid(m.currency === q.currency && m.minor >= 0n);
    return encodeMoney(m).minor;
  };
  const indexed = uniqueIndex(q.lines, (l) => l.id, maxLines);
  requireValid(indexed.size && !indexed.has('freight'));
  const lines = q.lines.map((l) => {
    fields(l, [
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
    ]);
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
  if (offer) {
    fields(offer, ['id', 'revision', 'zone', 'tenant', 'expiresAt', 'charge', 'taxClass']);
    requireValid(
      offer.tenant === q.tenant &&
        offer.zone === q.zone &&
        amt(offer.charge) === freight.charge &&
        offer.expiresAt >= q.expiresAt,
    );
  } else requireValid(freight.charge === '0');
  const taxes = boundedList(q.taxes, maxAllocations).map((t) => {
    fields(t, [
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
    ]);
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
      bps: natural(t.bps),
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
  fields(q.totals, Object.keys(calculated));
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
          revision: identifier(offer.revision),
          taxClass: identifier(offer.taxClass),
          expiresAt: natural(offer.expiresAt),
        }
      : null,
  };
}
