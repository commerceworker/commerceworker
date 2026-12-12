import { MemoryCatalogReader } from '@commerceworker/catalog/testing';
import { currency, money } from '@commerceworker/money';
import type { QuoteRequest } from '@commerceworker/pricing';
import { MemoryPriceBook } from '@commerceworker/pricing/testing';
import { MemoryShippingTable } from '@commerceworker/shipping/testing';
import { MemoryRateTable } from '@commerceworker/tax/testing';
import { type Clock, type Context, id } from '@commerceworker/util';
import { ManualClock } from '@commerceworker/util/testing';

export function basket(count = 3) {
  return basketWithClock(count, new ManualClock(50));
}

export function basketWithClock<C extends Clock>(count: number, clock: C, offerDeadline?: number) {
  const ctx: Context = { tenant: id('shop'), correlation: id('test') };
  const code = currency('USD'),
    unit = money(110n, code);
  const catalog = new MemoryCatalogReader([
    {
      tenant: ctx.tenant,
      id: 'book',
      sku: 'SKU',
      enabled: true,
      kind: 'physical',
      weightGrams: 200,
      taxClass: 'goods',
    },
    {
      tenant: ctx.tenant,
      id: 'download',
      sku: 'FILE',
      enabled: true,
      kind: 'digital',
      weightGrams: 0,
      taxClass: 'goods',
    },
  ]);
  const prices = new MemoryPriceBook(
    ['book', 'download'].map((variantId) => ({
      tenant: ctx.tenant,
      variantId,
      priceList: 'base',
      revision: 'p1',
      minQuantity: 1,
      unit,
      expiresAt: offerDeadline ?? 800,
    })),
  );
  const shipping = new MemoryShippingTable([
    {
      id: 'ground',
      tenant: ctx.tenant,
      zone: 'local',
      revision: 's1',
      expiresAt: offerDeadline ?? 600,
      charge: money(10n, code),
      taxClass: 'freight',
    },
    {
      // A slower alternative for the same service; a request selects it with `offer`.
      id: 'ground-saver',
      service: 'ground',
      tenant: ctx.tenant,
      zone: 'local',
      revision: 's1',
      expiresAt: offerDeadline ?? 600,
      charge: money(4n, code),
      taxClass: 'freight',
    },
  ]);
  const tax = new MemoryRateTable([
    {
      tenant: ctx.tenant,
      zone: 'local',
      policy: 'base',
      revision: 't1',
      expiresAt: offerDeadline ?? 700,
      rates: [
        {
          taxClass: 'goods',
          component: 'vat',
          jurisdiction: 'local',
          bps: 1000,
          inclusion: 'included',
          method: 'invoice',
          rounding: 'halfEven',
        },
        {
          taxClass: 'goods',
          component: 'sales',
          jurisdiction: 'local',
          bps: 1000,
          inclusion: 'additional',
          method: 'invoice',
          rounding: 'halfEven',
        },
        {
          taxClass: 'freight',
          component: 'sales',
          jurisdiction: 'local',
          bps: 1000,
          inclusion: 'additional',
          method: 'line',
          rounding: 'halfEven',
        },
      ],
    },
  ]);
  const request: QuoteRequest = {
    ctx,
    cartId: 'cart',
    cartVersion: 1,
    currency: code,
    priceList: 'base',
    rulesRevision: 'r1',
    rules: [
      {
        id: 'discount',
        priority: 1,
        kind: 'fixed',
        amount: money(2n, code),
        startsAt: 0,
        endsAt: offerDeadline ?? 900,
      },
    ],
    zone: 'local',
    service: 'ground',
    taxPolicy: 'base',
    lines: Array.from({ length: count }, (_, i) => ({
      id: `L${String(i).padStart(3, '0')}`,
      variantId: 'book',
      quantity: 1,
    })),
  };
  return { options: { catalog, prices, shipping, tax, clock }, request };
}
