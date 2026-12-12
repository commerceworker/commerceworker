export { MemoryPriceBook, type PriceEntry } from '../testing/memory-price-book.ts';

import { currency, money } from '@commerce-primitives/money';
import { type Context, id, requireValid } from '@commerce-primitives/util';
import { expectRefusal } from '@commerce-primitives/util/testing';
import type { PriceEntry } from '../testing/memory-price-book.ts';
import type { PriceRequest, PricingProvider } from './index.ts';
export async function testPricingProvider(
  create: (rows: readonly PriceEntry[]) => PricingProvider,
  signal: AbortSignal,
): Promise<void> {
  const ctx: Context = { tenant: id('shop'), correlation: id('test') };
  const code = currency('USD');
  const row: PriceEntry = {
    tenant: ctx.tenant,
    variantId: 'A',
    priceList: 'retail',
    revision: 'p1',
    unit: money(10n, code),
    expiresAt: 20,
    minQuantity: 1,
  };
  const euro = currency('EUR');
  const otherTenant = id<'tenant'>('partner');
  const provider = create([
    row,
    { ...row, minQuantity: 2, unit: money(9n, code) },
    { ...row, priceList: 'contract', revision: 'c1', unit: money(7n, code), expiresAt: 12 },
    { ...row, unit: money(8n, euro) },
    { ...row, tenant: otherTenant, unit: money(6n, code) },
  ]);
  const request: PriceRequest = {
    ctx,
    currency: code,
    priceList: 'retail',
    at: 0,
    lines: [{ id: 'line', variantId: 'A', quantity: 1 }],
  };
  const get = (r: PriceRequest, s: AbortSignal) => provider.quote(r, s);
  for (const quantity of [1, 2, 3]) {
    const p = await get({ ...request, lines: [{ id: 'line', variantId: 'A', quantity }] }, signal);
    requireValid(
      p.revision === 'p1' &&
        p.lines[0]?.unit.minor === (quantity === 1 ? 10n : 9n) &&
        p.lines[0]?.unit.currency === code &&
        p.expiresAt === 20,
    );
  }
  for (const [patch, minor, revision, expiresAt] of [
    [{ priceList: 'contract' }, 7n, 'c1', 12],
    [{ currency: euro }, 8n, 'p1', 20],
    [{ ctx: { ...ctx, tenant: otherTenant } }, 6n, 'p1', 20],
  ] as const) {
    const scoped = { ...request, ...patch };
    const quote = await get(scoped, signal);
    const line = quote.lines[0];
    requireValid(
      quote.tenant === scoped.ctx.tenant &&
        quote.priceList === scoped.priceList &&
        quote.currency === scoped.currency &&
        quote.revision === revision &&
        quote.expiresAt === expiresAt &&
        quote.lines.length === 1 &&
        line?.id === 'line' &&
        line.variantId === 'A' &&
        line.quantity === 1 &&
        line.unit.currency === scoped.currency &&
        line.unit.minor === minor,
    );
  }
  for (const patch of [
    { priceList: 'contract', at: 12 },
    { priceList: 'contract', currency: euro },
    { priceList: 'contract', ctx: { ...ctx, tenant: otherTenant } },
    { at: 20 },
    { lines: [{ id: 'line', variantId: 'B', quantity: 1 }] },
    { ctx: { ...ctx, tenant: id<'tenant'>('other') } },
  ])
    await expectRefusal((s) => get({ ...request, ...patch }, s), signal);
  await expectRefusal((s) => get(request, s), AbortSignal.abort());
}
