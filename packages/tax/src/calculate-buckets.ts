import { type Currency, money, roundRatio } from '@commerceworker/money';
import { boundedList, requireValid } from '@commerceworker/util';
import { apportionTax, type TaxBucket, type TaxLine, type TaxRate } from './index.ts';
export function calculateBuckets(
  lines: readonly TaxLine[],
  rates: readonly TaxRate[],
  code: Currency,
  maxLines = 101,
  maxRates = 8,
): readonly TaxBucket[] {
  boundedList(lines, maxLines);
  boundedList(rates, maxRates);
  if (!lines.length) return [];
  const included = rates.reduce((n, r) => n + (r.inclusion === 'included' ? r.bps : 0), 0);
  const divisor = BigInt(10000 + included);
  const buckets = rates.map((rate) => {
    const base = lines.reduce((n, l) => n + l.basis.minor, 0n);
    const tax = (n: bigint) => roundRatio(n * BigInt(rate.bps), divisor, rate.rounding);
    const amounts =
      rate.method === 'line'
        ? lines.map((l) => ({ id: l.id, amount: money(tax(l.basis.minor), code) }))
        : undefined;
    return {
      ...rate,
      lines,
      total: money(amounts ? amounts.reduce((n, l) => n + l.amount.minor, 0n) : tax(base), code),
      ...(amounts ? { amounts } : {}),
    };
  });
  const includedBuckets = buckets.filter((bucket) => bucket.inclusion === 'included');
  if (includedBuckets.length > 1) {
    const remaining = new Map(lines.map((line) => [line.id, line.basis.minor]));
    for (const bucket of includedBuckets) {
      for (const part of apportionTax(bucket, bucket.rounding, maxLines, {
        includedBps: included,
      })) {
        const available = remaining.get(part.id)!;
        requireValid(part.amount.minor <= available);
        remaining.set(part.id, available - part.amount.minor);
      }
    }
  }
  return buckets;
}
