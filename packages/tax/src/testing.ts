export { MemoryRateTable, type RatePolicy } from '../testing/memory-rate-table.ts';

import { currency, money } from '@commerce-primitives/money';
import { type Context, id, requireValid } from '@commerce-primitives/util';
import { expectRefusal } from '@commerce-primitives/util/testing';
import type { RatePolicy } from '../testing/memory-rate-table.ts';
import { apportionTax, type TaxProvider, type TaxRate, type TaxRequest } from './index.ts';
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
  const provider = create([policy]);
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
  requireValid(
    result.revision === 't1' && result.lines.length === 3 && result.buckets.length === 3,
  );
  for (const bucket of result.buckets) {
    const parts = apportionTax(bucket, bucket.rounding);
    requireValid(
      parts.length === 1 && parts[0]?.amount.minor === (bucket.component === 'ship' ? 0n : 10n),
    );
  }
  await expectRefusal((s) => provider.quote({ ...request, at: 55 }, s), signal);
  await expectRefusal(
    (s) => provider.quote({ ...request, ctx: { ...ctx, tenant: id('other') } }, s),
    signal,
  );
  await expectRefusal((s) => provider.quote(request, s), AbortSignal.abort());
}
