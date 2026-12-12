export { MemoryRateTable, type RatePolicy } from '../testing/memory-rate-table.ts';

import { currency, type LineAmount, money } from '@commerceworker/money';
import { CommerceError, type Context, id, requireValid } from '@commerceworker/util';
import { expectRefusal } from '@commerceworker/util/testing';
import type { RatePolicy } from '../testing/memory-rate-table.ts';
import {
  apportionTax,
  type TaxBucket,
  type TaxProvider,
  type TaxQuote,
  type TaxRate,
  type TaxRequest,
} from './index.ts';

/** Apportions every bucket the way a consumer does, with each class's summed included rates. */
function apportionAll(buckets: readonly TaxBucket[]): readonly (readonly LineAmount[])[] {
  const included = new Map<string, number>();
  for (const b of buckets)
    if (b.inclusion === 'included')
      included.set(b.taxClass, (included.get(b.taxClass) ?? 0) + b.bps);
  return buckets.map((b) =>
    apportionTax(b, b.rounding, 101, { includedBps: included.get(b.taxClass) ?? 0 }),
  );
}
function rejected(buckets: readonly TaxBucket[]): boolean {
  try {
    apportionAll(buckets);
    return false;
  } catch (error) {
    return error instanceof CommerceError && error.code === 'invalid';
  }
}
/** Asserts that the quote echoes exactly the requested lines and bases. */
function echoes(request: TaxRequest, result: TaxQuote): void {
  requireValid(
    result.zone === request.zone &&
      result.service === request.service &&
      result.lines.length === request.lines.length,
  );
  for (const line of request.lines) {
    const echoed = result.lines.find((l) => l.id === line.id);
    requireValid(
      echoed &&
        echoed.taxClass === line.taxClass &&
        echoed.basis.currency === line.basis.currency &&
        echoed.basis.minor === line.basis.minor,
    );
  }
}

/**
 * Conformance suite for a TaxProvider built from merchant-supplied rate policies. Covers included
 * and additional rates, exempt and zero-rated classes, freight, line and invoice rounding, scope,
 * expiry, abort, and consumer rejection of amounts that do not match the stated rate or basis.
 */
export async function testTaxProvider(
  create: (rows: readonly RatePolicy[]) => TaxProvider,
  signal: AbortSignal,
): Promise<void> {
  const ctx: Context = { tenant: id('shop'), correlation: id('test') };
  const code = currency('USD');
  const rate: TaxRate = {
    taxClass: 'goods',
    component: 'vat',
    jurisdiction: 'local',
    inclusion: 'included',
    bps: 1000,
    method: 'invoice',
    rounding: 'halfEven',
  };
  const policy: RatePolicy = {
    tenant: ctx.tenant,
    zone: 'local',
    policy: 'std',
    revision: 't1',
    expiresAt: 55,
    rates: [
      rate,
      { ...rate, component: 'extra', inclusion: 'additional', method: 'line' },
      { ...rate, taxClass: 'freight', component: 'ship', inclusion: 'additional', bps: 0 },
    ],
  };
  // The same 10% additional rate, rounded per line or once per invoice.
  const halfCent = (method: TaxRate['method']): RatePolicy => ({
    ...policy,
    policy: method,
    rates: [{ ...rate, inclusion: 'additional', method }],
  });
  const provider = create([policy, halfCent('line'), halfCent('invoice')]);
  const request: TaxRequest = {
    ctx,
    currency: code,
    zone: 'local',
    policy: 'std',
    service: 'ground',
    at: 0,
    lines: [
      { id: 'a', taxClass: 'goods', basis: money(110n, code) },
      { id: 'freight', taxClass: 'freight', basis: money(7n, code) },
      { id: 'b', taxClass: 'exempt', basis: money(15n, code) },
    ],
  };
  const result = await provider.quote(request, signal);
  requireValid(result.revision === 't1' && result.buckets.length === 3);
  echoes(request, result);
  const parts = apportionAll(result.buckets);
  result.buckets.forEach((bucket, i) => {
    const amounts = parts[i]!;
    requireValid(
      amounts.length === 1 && amounts[0]?.amount.minor === (bucket.component === 'ship' ? 0n : 10n),
    );
  });

  // Wrong rate or wrong basis: a consumer rejects each bucket whose stated rate or basis no
  // longer matches its amounts.
  result.buckets.forEach((bucket, i) => {
    if (bucket.total.minor === 0n) return;
    const tampered = (patch: Partial<TaxBucket>) =>
      result.buckets.map((b, j) => (j === i ? { ...b, ...patch } : b));
    requireValid(rejected(tampered({ bps: bucket.bps * 3 })));
    requireValid(
      rejected(
        tampered({
          lines: bucket.lines.map((l) => ({ ...l, basis: money(l.basis.minor * 10n, code) })),
        }),
      ),
    );
  });
  // A zero rate never charges tax, whatever the tolerance.
  const zero = result.buckets.find((b) => b.bps === 0);
  requireValid(zero && rejected([{ ...zero, total: money(1n, code) }]));

  // Two half-cent lines: rounding each line gives 0, rounding the invoice once gives 1.
  const halves: TaxRequest = {
    ...request,
    service: null,
    lines: ['a', 'b'].map((key) => ({ id: key, taxClass: 'goods', basis: money(5n, code) })),
  };
  for (const [method, total] of [
    ['line', 0n],
    ['invoice', 1n],
  ] as const) {
    const quote = await provider.quote({ ...halves, policy: method }, signal);
    echoes(halves, quote);
    const [bucket] = quote.buckets;
    requireValid(
      quote.buckets.length === 1 && bucket?.method === method && bucket.total.minor === total,
    );
    const [amounts] = apportionAll(quote.buckets);
    requireValid(amounts?.reduce((sum, l) => sum + l.amount.minor, 0n) === total);
  }

  await expectRefusal((s) => provider.quote({ ...request, at: 55 }, s), signal, 'invalid');
  await expectRefusal(
    (s) => provider.quote({ ...request, ctx: { ...ctx, tenant: id('other') } }, s),
    signal,
    'invalid',
  );
  await expectRefusal((s) => provider.quote(request, s), AbortSignal.abort(), 'aborted');
}
