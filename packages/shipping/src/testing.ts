export { MemoryShippingTable, type ShippingRate } from '../testing/memory-shipping-table.ts';

import { currency, money } from '@commerceworker/money';
import { CommerceError, type Context, id, requireValid } from '@commerceworker/util';
import { expectRefusal } from '@commerceworker/util/testing';
import type { ShippingRate } from '../testing/memory-shipping-table.ts';
import {
  type ShippingOffer,
  type ShippingProvider,
  type ShippingRequest,
  selectOffer,
} from './index.ts';

/** The most offers a consumer accepts from one response by default. */
const offerLimit = 16;

/**
 * Conformance suite for a ShippingProvider built from fixture rates. Covers zone, service,
 * currency, tenant and time matching, digital-only baskets, several offers per service with
 * deterministic IDs, a bounded response, and abort.
 */
export async function testShippingProvider(
  create: (rows: readonly ShippingRate[]) => ShippingProvider,
  signal: AbortSignal,
): Promise<void> {
  const ctx: Context = { tenant: id('shop'), correlation: id('test') };
  const code = currency('USD');
  const item: ShippingOffer = {
    id: 'ground',
    zone: 'west',
    tenant: ctx.tenant,
    revision: 's1',
    expiresAt: 99,
    charge: money(3n, code),
    taxClass: 'freight',
  };
  const provider = create([
    item,
    { ...item, id: 'ground-saver', service: 'ground', charge: money(2n, code), expiresAt: 50 },
    // One more offer than a consumer accepts, all for the same zone and service.
    ...Array.from({ length: offerLimit + 1 }, (_, i) => ({
      ...item,
      zone: 'bulk',
      id: `bulk${String(i).padStart(2, '0')}`,
      service: 'ground',
    })),
  ]);
  const request: ShippingRequest = {
    ctx,
    currency: code,
    zone: 'west',
    service: 'ground',
    at: 0,
    lines: [{ id: 'a', quantity: 1, weightGrams: 2, net: money(7n, code) }],
  };
  const get = (r: ShippingRequest, s: AbortSignal) => provider.quote(r, s);
  const first = await get(request, signal);
  requireValid(selectOffer(first, 'ground', 98).charge.minor === 3n);
  requireValid(selectOffer(first, 'ground-saver', 49).charge.minor === 2n);

  // Several offers for one service keep the same IDs in the same order on every call.
  const ids = (offers: readonly ShippingOffer[]) => offers.map((o) => o.id).join(',');
  const second = await get(request, signal);
  requireValid(first.length === 2 && ids(first) === ids(second));
  requireValid(new Set(first.map((o) => o.id)).size === 2);
  requireValid(ids(await get({ ...request, at: 50 }, signal)) === 'ground');

  for (const patch of [
    { at: 99 },
    { zone: 'east' },
    { service: 'air' },
    {
      currency: currency('EUR'),
      lines: [{ id: 'a', quantity: 1, weightGrams: 2, net: money(7n, currency('EUR')) }],
    },
    { lines: [] },
    { ctx: { ...ctx, tenant: id<'tenant'>('other') } },
  ])
    requireValid(!(await get({ ...request, ...patch }, signal)).length);

  // A response longer than the consumer's limit is refused with CapacityError, by the provider
  // or by the consumer.
  const consumerRefuses = (offers: readonly ShippingOffer[]) =>
    expectRefusal(async () => selectOffer(offers, 'bulk00', 0, offerLimit), signal, 'capacity');
  await consumerRefuses(
    Array.from({ length: offerLimit + 1 }, (_, i) => ({ ...item, id: `stub${i}` })),
  );
  let bulk: readonly ShippingOffer[] | undefined;
  try {
    bulk = await get({ ...request, zone: 'bulk' }, signal);
  } catch (error) {
    requireValid(error instanceof CommerceError && error.code === 'capacity');
  }
  if (bulk) await consumerRefuses(bulk);

  await expectRefusal((s) => get({ ...request, zone: '' }, s), signal, 'invalid');
  await expectRefusal((s) => get(request, s), AbortSignal.abort(), 'aborted');
}
