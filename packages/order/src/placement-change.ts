import {
  type CommerceStore,
  encodeCanonicalJson,
  type Mutation,
  mergeMutations,
  type Prepared,
  writeEntity,
} from '@commerceworker/events';
import { storedSettlement, verifyPurchaseStock } from '@commerceworker/inventory';
import type { Payment } from '@commerceworker/payment';
import type { Quote } from '@commerceworker/pricing';
import { type Clock, type Context, requireValid } from '@commerceworker/util';
import { orderReadCeilings } from './limits.ts';
import type { Order } from './order.ts';
import { verifyPlacementComponents } from './payment-funding.ts';
import { guard, recordKey as key } from './records.ts';
import { type ArchivedQuote, archiveDigest, archiveQuote } from './snapshot.ts';
export function placementChange(
  ctx: Context,
  orderId: string,
  checkoutId: string,
  reservationId: string,
  q: ArchivedQuote,
  hash: string,
  allocation: Mutation,
  paymentVersion: number,
): Prepared<Order> {
  const result: Order = {
    id: orderId,
    tenant: ctx.tenant,
    checkoutId: checkoutId,
    reservationId: reservationId,
    version: 1,
    state: 'placed',
    currency: q.currency,
    payable: q.totals.payable,
    quoteHash: hash,
    lines: q.lines.map((l) => ({
      id: l.id,
      kind: l.kind,
      ordered: l.quantity,
      allocated: 0,
      dispatched: 0,
      delivered: 0,
    })),
    fulfillments: [],
  };
  const change = mergeMutations(ctx, [
    guard(ctx, 'payment', orderId, paymentVersion),
    allocation,
    writeEntity(ctx, key('order_quote', orderId), 0, q, 'order.quote_archived', { hash }),
    writeEntity(ctx, key('checkout_order', checkoutId), 0, { orderId }, 'order.checkout_linked', {
      orderId,
    }),
    {
      ...writeEntity(ctx, key('order', orderId), 0, result, 'order.placed', {
        checkoutId: checkoutId,
        hash,
      }),
      validUntil: q.expiresAt,
    },
  ]);
  return { change, result };
}
/** Verifies checkout placement, including stock movements and the exact immutable quote archive. */
export async function verifyCheckoutPlacement(
  store: CommerceStore,
  ctx: Context,
  id: string,
  quote: Quote,
  payment: Payment | null,
  prepared: Prepared<Order>,
  clock: Clock,
  s: AbortSignal,
): Promise<Prepared<Order>> {
  const bounds = { items: 1048576, bytes: 16777216 };
  const offered = encodeCanonicalJson(prepared, bounds);
  const q = archiveQuote(quote, orderReadCeilings.lines, orderReadCeilings.allocations);
  requireValid(q.tenant === ctx.tenant && (q.totals.payable === '0') === (payment === null));
  if (payment) {
    requireValid(
      payment.tenant === ctx.tenant &&
        payment.id === id &&
        payment.state === 'authorized' &&
        payment.amount.currency === q.currency &&
        payment.amount.minor === q.totals.payable,
    );
    verifyPlacementComponents(payment, q);
  }
  const allocation = await storedSettlement(
    store,
    ctx,
    { kind: 'allocate', id, checkoutId: id, orderId: id },
    clock,
    s,
  );
  verifyPurchaseStock(q, allocation.result, orderReadCeilings.lines, orderReadCeilings.slices);
  const expected = placementChange(
    ctx,
    id,
    id,
    id,
    q,
    await archiveDigest(q, s),
    allocation.change,
    payment?.version ?? 0,
  );
  requireValid(encodeCanonicalJson(expected, bounds) === offered);
  return expected;
}
