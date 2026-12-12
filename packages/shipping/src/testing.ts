export { MemoryShippingTable } from '../testing/memory-shipping-table.ts';

import { currency, money } from '@commerce-primitives/money';
import { type Context, id, requireValid } from '@commerce-primitives/util';
import { expectRefusal } from '@commerce-primitives/util/testing';
import {
  type ShippingOffer,
  type ShippingProvider,
  type ShippingRequest,
  selectOffer,
} from './index.ts';
export async function testShippingProvider(
  create: (rows: readonly ShippingOffer[]) => ShippingProvider,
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
  const provider = create([item]);
  const request: ShippingRequest = {
    ctx,
    currency: code,
    zone: 'west',
    service: 'ground',
    at: 0,
    lines: [{ id: 'a', quantity: 1, weightGrams: 2, net: money(7n, code) }],
  };
  const get = (r: ShippingRequest, s: AbortSignal) => provider.quote(r, s);
  requireValid(selectOffer(await get(request, signal), 'ground', 98).charge.minor === 3n);
  for (const patch of [
    { at: 99 },
    { zone: 'east' },
    { service: 'air' },
    { lines: [] },
    { ctx: { ...ctx, tenant: id<'tenant'>('other') } },
  ])
    requireValid(!(await get({ ...request, ...patch }, signal)).length);
  await expectRefusal((s) => get(request, s), AbortSignal.abort());
}
