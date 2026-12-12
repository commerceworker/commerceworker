import { CartService } from '@commerce-primitives/cart';
import { CheckoutService } from '@commerce-primitives/checkout';
import type { CommerceStore } from '@commerce-primitives/events';
import { MemoryCommerceStore } from '@commerce-primitives/events/testing';
import { InventoryService } from '@commerce-primitives/inventory';
import { OrderService } from '@commerce-primitives/order';
import { type PaymentProvider, PaymentService } from '@commerce-primitives/payment';
import { MemoryPaymentProcessor } from '@commerce-primitives/payment/testing';
import {
  QuoteEngine,
  type QuoteEngineOptions,
  type QuoteRequest,
} from '@commerce-primitives/pricing';
import { id, requireValid } from '@commerce-primitives/util';

export function checkoutServices(
  options: QuoteEngineOptions,
  store: CommerceStore,
  provider: PaymentProvider,
  ttlMs = 900000,
) {
  const { clock } = options,
    cart = new CartService(store, { clock }),
    quotes = new QuoteEngine(options),
    payments = new PaymentService(store, provider, clock),
    inventory = new InventoryService(store, clock, { ttlMs });
  const orders = new OrderService({ store, payments, inventory, clock }),
    checkout = new CheckoutService({ store, payments, inventory, clock, quotes, orders });
  return { cart, payments, inventory, orders, checkout, quotes };
}
export async function acceptPurchase(
  {
    cart,
    inventory,
    checkout,
  }: Pick<ReturnType<typeof checkoutServices>, 'cart' | 'inventory' | 'checkout'>,
  request: QuoteRequest,
  signal: AbortSignal,
): Promise<void> {
  const { ctx } = request;
  const c = (key: string, expected: number) => ({ ctx, expected, key: id<'command'>(key) });
  await cart.apply(
    c('create_cart', 0),
    'cart',
    { kind: 'create', currency: request.currency },
    signal,
  );
  const basket = await cart.apply(
    c('add', 1),
    'cart',
    { kind: 'edit', edits: [{ kind: 'add', variantId: 'book', quantity: 1 }] },
    signal,
  );
  await inventory.adjust(c('receive', 0), { location: 'west', sku: 'SKU' }, 1, signal);
  await checkout.execute(c('create', 0), 'purchase', { kind: 'create', cartId: 'cart' }, signal);
  const quoted = await checkout.execute(
    c('quote', 1),
    'purchase',
    { kind: 'quote', request: { ...request, cartVersion: basket.version, lines: basket.lines } },
    signal,
  );
  requireValid(quoted.quoteDigest);
  const quote = await checkout.quoted(ctx, quoted.id, signal, quoted.quoteDigest);
  await checkout.execute(
    c('accept', 2),
    'purchase',
    {
      kind: 'accept',
      digest: quote.digest,
      allocations: [{ lineId: basket.lines[0]!.id, location: 'west', quantity: 1 }],
      method: { tenant: ctx.tenant, account: 'merchant', vaultId: 'vm_fixture' },
    },
    signal,
  );
}
export async function purchase(
  options: QuoteEngineOptions,
  request: QuoteRequest,
  signal: AbortSignal,
): Promise<void> {
  const { clock } = options,
    { ctx } = request;
  const store = new MemoryCommerceStore(clock),
    provider = new MemoryPaymentProcessor(clock);
  const services = checkoutServices(options, store, provider);
  const { cart, inventory, checkout, orders, quotes, payments } = services;
  await acceptPurchase(services, request, signal);
  const recovered = await checkout.recover(ctx, null, 50, signal);
  requireValid(
    recovered.items.includes('purchase') &&
      (await checkout.load(ctx, 'purchase', signal))?.state === 'completed' &&
      (await orders.load(ctx, 'purchase', signal))?.state === 'placed' &&
      (await cart.load(ctx, 'cart', signal))?.status === 'converted',
  );
  await Promise.all([
    checkout.close(signal),
    cart.close(signal),
    orders.close(signal),
    inventory.close(signal),
    payments.close(signal),
    quotes.close(signal),
    provider.close(signal),
    store.close(signal),
  ]);
}
