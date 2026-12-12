import { commandDigest } from '@commerceworker/events';
import { CommerceError, type Context, id, requireValid } from '@commerceworker/util';
import type { ShipmentReceiver } from '../dispatch-export.ts';
import { type CreditAuthority, creditRequestId } from '../purchase-credit.ts';

const ctx: Context = { tenant: id('shop'), correlation: id('test') };
const other: Context = { ...ctx, tenant: id('other') };
async function refuses(call: Promise<unknown>, code: string): Promise<void> {
  try {
    await call;
  } catch (error) {
    requireValid(error instanceof CommerceError && error.code === code);
    return;
  }
  throw new Error('Expected adapter refusal');
}
/** Supply a fresh shop/buyer USD account with 100 minor units and net-30 terms. */
export async function testCreditAuthority(adapter: CreditAuthority, s: AbortSignal): Promise<void> {
  const request = {
    account: 'buyer',
    purchaseOrder: 'contract',
    revision: 1,
    netDays: 30,
    currency: 'USD',
    minor: '75',
    quoteDigest: 'a'.repeat(64),
  };
  const key = await creditRequestId(ctx, request.account, request.purchaseOrder, s);
  const digest = await commandDigest([ctx.tenant, key, request], s);
  await refuses(adapter.reserve(ctx, key, request, AbortSignal.abort()), 'aborted');
  requireValid((await adapter.lookup(ctx, key, s)) === null);
  const decision = await adapter.reserve(ctx, key, request, s);
  requireValid(decision.status === 'approved' && decision.digest === digest);
  requireValid(
    (await adapter.reserve(ctx, key, request, s)).status === 'approved' &&
      (await adapter.lookup(other, key, s)) === null,
  );
  await refuses(adapter.reserve(ctx, key, { ...request, minor: '1' }, s), 'idempotency');
  const second = { ...request, purchaseOrder: 'next' };
  requireValid(
    (
      await adapter.reserve(
        ctx,
        await creditRequestId(ctx, second.account, second.purchaseOrder, s),
        second,
        s,
      )
    ).status === 'declined',
  );
  for (let i = 0; i < 2; i++)
    requireValid((await adapter.release(ctx, key, digest, s)).status === 'released');
  requireValid((await adapter.reserve(ctx, key, request, s)).status === 'released');
}
export async function testShipmentReceiver(
  adapter: ShipmentReceiver,
  s: AbortSignal,
): Promise<void> {
  const notice = {
    tenant: ctx.tenant,
    orderId: 'order',
    fulfillmentId: 'box',
    lines: [{ lineId: 'item', location: 'west', quantity: 1 }],
  };
  const changed = { ...notice, lines: [{ ...notice.lines[0]!, quantity: 2 }] };
  await refuses(adapter.recordDispatch(changed, AbortSignal.abort()), 'aborted');
  await refuses(adapter.recordDispatch({ ...changed, lines: [] }, s), 'invalid');
  await adapter.recordDispatch(notice, s);
  await adapter.recordDispatch(notice, s);
  await refuses(adapter.recordDispatch(changed, s), 'idempotency');
  await adapter.recordDispatch({ ...changed, tenant: other.tenant }, s);
}
