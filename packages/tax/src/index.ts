import {
  allocate,
  type Currency,
  type LineAmount,
  type Money,
  nonnegative,
  type Rounding,
  roundRatio,
} from '@commerceworker/money';
import {
  boundedList,
  type Context,
  type Id,
  identifier,
  natural,
  requireValid,
  uniqueIndex,
} from '@commerceworker/util';
import { taxScope } from './tax-scope.ts';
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
  readonly zone: string;
  readonly service: string | null;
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
/** How apportionTax reconciles a bucket's amounts with its stated rate. */
export interface TaxReconciliation {
  /**
   * Sum of the included rates, in basis points, applicable to each line in the bucket. Rates
   * apply to the pre-tax base: basis * bps / (10000 + includedBps). Defaults to the bucket's own
   * rate when it is included and to 0 when it is additional.
   */
  readonly includedBps?: number;
  /**
   * Largest accepted difference, in minor units, between a stated amount and the stated rate
   * applied to its basis: per line for the `line` method, per bucket for `invoice`. Default 1.
   */
  readonly tolerance?: number;
}
/** Ceiling for TaxReconciliation.tolerance. */
export const maxTaxTolerance = 100;
// Fixed ceiling for the summed included rates of one class: 100 components at 100%.
const maxIncludedBps = 1_000_000;
/** Validates a tax request and returns a copy of its lines, reading each field once. */
export function taxLines(input: TaxRequest, maxLines = 101): readonly TaxLine[] {
  return taxScope(input, maxLines).lines;
}
function record(value: unknown): asserts value is object {
  requireValid(value !== null && typeof value === 'object');
}
/**
 * Validates a tax bucket and returns its per-line amounts. An invoice bucket without amounts is
 * allocated by basis. Every amount must match the stated rate applied to its basis within the
 * tolerance. Malformed or inconsistent buckets throw CommerceError('invalid').
 */
export function apportionTax(
  bucket: TaxBucket,
  mode: Rounding,
  maxLines = 101,
  reconcile: TaxReconciliation = {},
): readonly LineAmount[] {
  record(bucket);
  record(reconcile);
  const {
    component,
    jurisdiction,
    taxClass,
    inclusion,
    bps: statedBps,
    method,
    rounding,
    lines: bucketLines,
    total: inputTotal,
    amounts: inputAmounts,
  } = bucket;
  identifier(component);
  identifier(jurisdiction);
  identifier(taxClass);
  const bps = natural(statedBps, 0, 10000);
  requireValid(inclusion === 'included' || inclusion === 'additional');
  requireValid(method === 'invoice' || method === 'line');
  requireValid(mode === rounding);
  roundRatio(0n, 1n, rounding);
  const own = inclusion === 'included' ? bps : 0;
  const divisor = BigInt(10000 + natural(reconcile.includedBps ?? own, own, maxIncludedBps));
  const tolerance = BigInt(natural(reconcile.tolerance ?? 1, 0, maxTaxTolerance));
  record(inputTotal);
  const total = nonnegative(inputTotal, inputTotal.currency);
  const code = total.currency;
  const shares = boundedList(bucketLines, maxLines).map((line) => {
    record(line);
    const { id: lineId, taxClass: lineClass, basis } = line;
    record(basis);
    requireValid(identifier(lineClass) === taxClass);
    return { id: identifier(lineId), weight: nonnegative(basis, code).minor };
  });
  uniqueIndex(shares, (l) => l.id, maxLines);
  requireValid(shares.length > 0);
  // The stated rate bounds every amount: a zero rate charges nothing, and any other rate may
  // differ from the rate applied to its basis by at most the tolerance.
  function reconciles(amount: bigint, basis: bigint): boolean {
    if (bps === 0) return amount === 0n;
    const expected = roundRatio(basis * BigInt(bps), divisor, rounding);
    return (amount > expected ? amount - expected : expected - amount) <= tolerance;
  }
  const basisTotal = shares.reduce((sum, l) => sum + l.weight, 0n);
  if (inclusion === 'included') requireValid(total.minor <= basisTotal);
  if (method === 'invoice') requireValid(reconciles(total.minor, basisTotal));
  else requireValid(bps !== 0 || total.minor === 0n);
  if (inputAmounts === undefined) {
    requireValid(method === 'invoice');
    return allocate(total, shares, { maxShares: maxLines });
  }
  const amounts = uniqueIndex(
    boundedList(inputAmounts, maxLines).map((part) => {
      record(part);
      const { id: lineId, amount } = part;
      record(amount);
      return { id: identifier(lineId), amount: nonnegative(amount, code) };
    }),
    (l) => l.id,
    maxLines,
  );
  requireValid(amounts.size === shares.length);
  let sum = 0n;
  const result = shares.map((l) => {
    const part = amounts.get(l.id);
    requireValid(part);
    const amount = part.amount;
    requireValid(l.weight > 0n || amount.minor === 0n);
    if (inclusion === 'included') requireValid(amount.minor <= l.weight);
    if (method === 'line') requireValid(reconciles(amount.minor, l.weight));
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
