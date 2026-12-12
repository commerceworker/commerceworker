import type { PaymentProvider } from '@commerceworker/payment';
import { MemoryPaymentProcessor } from '@commerceworker/payment/testing';
import { type Clock, CommerceError, requireValid, SystemClock } from '@commerceworker/util';
import { acceptPurchase, checkoutServices } from '../checkout/purchase.ts';
import { basketWithClock } from '../quotes/basket.ts';
import { SqliteCommerceStore } from './sqlite-store.ts';

export async function checkoutStep(
  file: string,
  step: 'accept' | 'recover',
  clock: Clock,
  provider: PaymentProvider,
  signal: AbortSignal,
) {
  // The demo product and rates stay on sale; QuoteEngine still limits each quote's lifetime.
  const { options, request } = basketWithClock(1, clock, Number.MAX_SAFE_INTEGER);
  await using store = new SqliteCommerceStore(file);
  const services = checkoutServices(options, store, provider);
  const { checkout, cart, orders, inventory, payments } = services;
  const { ctx } = request;
  try {
    if (step === 'accept') await acceptPurchase(services, request, signal);
    else {
      requireValid(await checkout.load(ctx, 'purchase', signal));
      const page = await checkout.recover(ctx, null, 50, signal);
      const failure = page.failures.find((item) => item.id === 'purchase');
      if (failure) throw new CommerceError(failure.code);
    }
    const state = await checkout.load(ctx, 'purchase', signal);
    const payment = await payments.load(ctx, 'purchase', signal);
    const order = await orders.load(ctx, 'purchase', signal);
    const reservation = await inventory.load(ctx, 'purchase', signal);
    const basket = await cart.load(ctx, request.cartId, signal);
    requireValid(state && payment && reservation && basket);
    return {
      checkout: state.state,
      cart: basket.status,
      reservation: reservation.state,
      payment: payment.state,
      order: order?.state ?? null,
      amount: payment.amount,
    };
  } finally {
    await Promise.all(Object.values(services).map((service) => service.close()));
    await Promise.all([
      options.catalog.close(),
      options.prices.close(),
      options.tax.close(),
      options.shipping.close(),
    ]);
  }
}
if (import.meta.main) {
  const [step, file] = process.argv.slice(2);
  if ((step !== 'accept' && step !== 'recover') || !file)
    throw new TypeError('Pass accept or recover and a dedicated SQLite file path');
  await using clock = new SystemClock();
  await using processor = new MemoryPaymentProcessor(clock);
  console.log(
    JSON.stringify(await checkoutStep(file, step, clock, processor, new AbortController().signal)),
  );
}
