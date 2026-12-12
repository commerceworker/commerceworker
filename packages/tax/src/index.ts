import {
  allocate,
  type Currency,
  currency,
  type LineAmount,
  type Money,
  nonnegative,
  type Rounding,
  roundRatio,
} from '@commerce-primitives/money';
import {
  type Context,
  context,
  type Id,
  id,
  integer,
  requireValid,
  uniqueIndex,
} from '@commerce-primitives/util';
export interface TaxLine {
  readonly id: string;
  readonly taxClass: string;
  readonly basis: Money;
}
export interface TaxRequest {
  readonly ctx: Context;
  readonly currency: Currency;
  readonly zone: string;
  readonly service: string | null;
  readonly policy: string;
  readonly at: number;
  readonly lines: readonly TaxLine[];
}
export interface TaxBucket {
  readonly component: string;
  readonly jurisdiction: string;
  readonly taxClass: string;
  readonly inclusion: 'included' | 'additional';
  readonly bps: number;
  readonly method: 'invoice' | 'line';
  readonly rounding: Rounding;
  readonly lines: readonly TaxLine[];
  readonly total: Money;
  readonly amounts?: readonly LineAmount[];
}
export interface TaxQuote {
  readonly tenant: Id<'tenant'>;
  readonly policy: string;
  readonly revision: string;
  readonly expiresAt: number;
  readonly lines: readonly TaxLine[];
  readonly buckets: readonly TaxBucket[];
}
export interface TaxProvider {
  quote(input: TaxRequest, signal: AbortSignal): Promise<TaxQuote>;
}
export function taxLines(input: TaxRequest, maxLines = 101): readonly TaxLine[] {
  context(input.ctx);
  currency(input.currency);
  id(input.zone);
  id(input.policy);
  if (input.service !== null) id(input.service);
  integer(input.at, 0);
  uniqueIndex(input.lines, (l) => l.id, maxLines);
  return input.lines.map((l) => ({
    id: l.id,
    taxClass: id(l.taxClass),
    basis: nonnegative(l.basis, input.currency),
  }));
}
export function apportionTax(
  bucket: TaxBucket,
  mode: Rounding,
  maxLines = 101,
): readonly LineAmount[] {
  id(bucket.component);
  id(bucket.jurisdiction);

  integer(bucket.bps, 0, 10000);
  const { inclusion, method, taxClass, total: inputTotal, amounts: inputAmounts } = bucket;
  requireValid(inclusion === 'included' || inclusion === 'additional');
  id(taxClass);
  requireValid(method === 'invoice' || method === 'line');
  roundRatio(0n, 1n, mode);
  requireValid(mode === bucket.rounding);
  const total = nonnegative(inputTotal, inputTotal.currency);
  const basis = uniqueIndex(bucket.lines, (l) => l.id, maxLines);
  requireValid(basis.size > 0);
  const shares = Array.from(basis, ([lineId, l]) => {
    requireValid(l.taxClass === taxClass);
    return { id: lineId, weight: nonnegative(l.basis, total.currency).minor };
  });
  if (inputAmounts === undefined) {
    requireValid(method === 'invoice');
    if (inclusion === 'included')
      requireValid(total.minor <= shares.reduce((sum, l) => sum + l.weight, 0n));
    return allocate(total, shares, { maxShares: maxLines });
  }
  const amounts = uniqueIndex(inputAmounts, (l) => l.id, maxLines);
  requireValid(amounts.size === basis.size);
  let sum = 0n;
  const result = shares.map((l) => {
    const a = amounts.get(l.id);
    requireValid(a);
    const amount = nonnegative(a.amount, total.currency);
    requireValid(l.weight > 0n || amount.minor === 0n);
    if (inclusion === 'included') requireValid(amount.minor <= l.weight);
    sum += amount.minor;
    return { id: l.id, amount };
  });
  requireValid(sum === total.minor);
  return result;
}
export interface TaxRate {
  readonly component: string;
  readonly jurisdiction: string;
  readonly taxClass: string;
  readonly inclusion: 'included' | 'additional';
  readonly bps: number;
  readonly method: 'invoice' | 'line';
  readonly rounding: Rounding;
}
