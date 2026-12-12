import { MemoryCommerceStore } from '@commerceworker/events/testing';
import { InventoryService } from '@commerceworker/inventory';
import { money } from '@commerceworker/money';
import {
  allocatableOrderQuantities,
  archiveQuote,
  OrderService,
  paymentComponents,
  pendingDeliveryQuantities,
} from '@commerceworker/order';
import { type PaymentProvider, PaymentService } from '@commerceworker/payment';
import { MemoryPaymentProcessor } from '@commerceworker/payment/testing';
import type { Quote } from '@commerceworker/pricing';
import { type Clock, type Context, id, requireValid } from '@commerceworker/util';

export async function placedOrder(
  ctx: Context,
  clock: Clock,
  quote: Quote,
  signal: AbortSignal,
  loseRefund = false,
) {
  const store = new MemoryCommerceStore(clock),
    inventory = new InventoryService(store, clock),
    processor = new MemoryPaymentProcessor(clock);
  const provider: PaymentProvider = {
    retentionMs: processor.retentionMs,
    lookup: (l, s) => processor.lookup(l, s),
    submit: async (l, s) => {
      const reply = await processor.submit(l, s);
      if (loseRefund && l.kind === 'refund') throw Error('Processor reply lost');
      return reply;
    },
  };
  const payments = new PaymentService(store, provider, clock),
    options = { store, inventory, payments, clock };
  const orders = new OrderService(options);
  const c = (name: string, expected: number) => ({ ctx, expected, key: id<'command'>(name) });
  const physical = quote.lines.filter((l) => l.kind === 'physical'),
    stock = new Map<string, number>();
  for (const line of physical) stock.set(line.sku, (stock.get(line.sku) ?? 0) + line.quantity);
  for (const [sku, count] of stock)
    await inventory.adjust(c('seed', 0), { location: 'west', sku }, count, signal);
  await inventory.reserve(
    c('hold', 0),
    {
      id: 'hold',
      checkoutId: 'checkout',
      lines: quote.lines.map((l) =>
        l.kind === 'digital'
          ? { kind: 'digital', lineId: l.id, quantity: l.quantity }
          : { kind: 'physical', lineId: l.id, quantity: l.quantity, location: 'west', sku: l.sku },
      ),
    },
    signal,
  );
  if (quote.totals.payable.minor > 0n)
    await payments.execute(
      c('authorize', 0),
      {
        kind: 'authorize',
        paymentId: 'order',
        account: 'merchant',
        method: { tenant: ctx.tenant, account: 'merchant', vaultId: 'vm_fixture' },
        amount: quote.totals.payable,
        // Placement requires the per-line, freight and additional-tax components of the quote.
        components: paymentComponents(archiveQuote(quote)).map((c) => ({
          id: c.id,
          units: c.units,
          amount: money(BigInt(c.minor), quote.currency),
        })),
      },
      signal,
    );
  const placement = { checkoutId: 'checkout', reservationId: 'hold', quote };
  await orders.place(c('place', 0), 'order', placement, signal);
  return { store, orders, inventory, payments, options, c, placement };
}
export async function shipOrder(
  ctx: Context,
  clock: Clock,
  quote: Quote,
  signal: AbortSignal,
): Promise<void> {
  const { store, orders, inventory, payments, c } = await placedOrder(ctx, clock, quote, signal);
  const line = quote.lines[0]!;
  requireValid(quote.lines.length === 1 && line.quantity === 2);
  await payments.execute(c('capture', 2), { kind: 'capture', paymentId: 'order' }, signal);
  let version = 1;
  for (const fulfillmentId of ['first', 'second']) {
    const lines = [{ lineId: line.id, location: 'west', quantity: 1 }];
    const allocated = await orders.apply(
      c(`allocate_${fulfillmentId}`, version),
      'order',
      {
        kind: 'allocate',
        fulfillmentId,
        lines,
      },
      signal,
    );
    const race = await Promise.allSettled(
      ['dispatch_a', 'dispatch_b'].map((key) =>
        orders.apply(
          c(`${key}_${fulfillmentId}`, allocated.version),
          'order',
          { kind: 'dispatch', fulfillmentId, lines },
          signal,
        ),
      ),
    );
    const dispatched = race.filter((r) => r.status === 'fulfilled');
    requireValid(
      dispatched.length === 1 && pendingDeliveryQuantities(dispatched[0]!.value).get(line.id) === 1,
    );
    const delivered = await orders.apply(
      c(`deliver_${fulfillmentId}`, allocated.version + 1),
      'order',
      {
        kind: 'deliver',
        fulfillmentId,
        lines,
      },
      signal,
    );
    requireValid(
      delivered.state === (fulfillmentId === 'first' ? 'partially_fulfilled' : 'fulfilled') &&
        allocatableOrderQuantities(delivered).get(line.id) === (fulfillmentId === 'first' ? 1 : 0),
    );
    version = delivered.version;
  }
  const closed = await orders.apply(c('close', version), 'order', { kind: 'close' }, signal);
  requireValid(closed.lines.every((l) => l.delivered === l.ordered) && closed.state === 'closed');
  const stock = await inventory.level(ctx, { location: 'west', sku: line.sku }, signal);
  requireValid(stock?.onHand === 0 && stock.allocated === 0);
  const historical = await orders.history(ctx, 'order', signal);
  requireValid(
    historical?.totals.payable === String(quote.totals.payable.minor) &&
      historical.discounts[0]?.amount === String(quote.discounts[0]?.amount.minor) &&
      historical.taxes.every((t, i) => t.amount === String(quote.taxes[i]?.amount.minor)),
  );
  await orders.close(signal);
  await inventory.close(signal);
  await payments.close(signal);
  await store.close(signal);
}
