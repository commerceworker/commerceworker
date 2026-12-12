# Getting started

This tutorial takes one cart from empty to a placed order: it stocks a product, fills a cart, prices it, takes payment and places the order. Everything runs in memory, with the fakes each package ships for tests, so you need no database or payment account. At the end you will know which services a purchase needs and how they share one store.

The packages are not on npm yet. Until the first release, run the code inside a clone of this repository, from `examples/getting-started`, which already depends on every package used here:

```sh
git clone https://github.com/commerceworker/commerceworker.git
cd commerceworker
pnpm install --frozen-lockfile
cd examples/getting-started
```

Use Node 24 or later and paste each step into one file, for example `purchase.ts`, then run `node purchase.ts`. Node runs TypeScript directly.

## 1. Describe what you sell

A quote needs four providers: the catalog says what a product is, the price book what it costs, the shipping table how it ships and the rate table how it is taxed. In production these read your own systems. Here, the in-memory versions from each package's `/testing` entry point hold one mug, one price, one shipping offer and an 8% sales tax.

Amounts are integers in the currency's minor units, as `bigint`: `money(1200n, usd)` is $12.00. Times are milliseconds on the clock you pass in. `ManualClock` starts at 0 and moves only when told to, so every offer below is valid for the first hour.

<!-- readme-test: cwd=examples/getting-started -->

```ts
import { CartService } from '@commerceworker/cart';
import { MemoryCatalogReader } from '@commerceworker/catalog/testing';
import { CheckoutService } from '@commerceworker/checkout';
import { MemoryCommerceStore } from '@commerceworker/events/testing';
import { InventoryService } from '@commerceworker/inventory';
import { currency, money } from '@commerceworker/money';
import { OrderService } from '@commerceworker/order';
import { PaymentService } from '@commerceworker/payment';
import { MemoryPaymentProcessor } from '@commerceworker/payment/testing';
import { QuoteEngine } from '@commerceworker/pricing';
import { MemoryPriceBook } from '@commerceworker/pricing/testing';
import { MemoryShippingTable } from '@commerceworker/shipping/testing';
import { MemoryRateTable } from '@commerceworker/tax/testing';
import { type Context, id } from '@commerceworker/util';
import { ManualClock } from '@commerceworker/util/testing';

const signal = AbortSignal.timeout(10_000);
const ctx: Context = { tenant: id('shop'), correlation: id('getting-started') };
const usd = currency('USD');
const hour = 3_600_000;
const clock = new ManualClock();

const catalog = new MemoryCatalogReader([
  {
    tenant: ctx.tenant,
    id: 'mug',
    sku: 'MUG-1',
    enabled: true,
    kind: 'physical',
    weightGrams: 350,
    taxClass: 'goods',
  },
]);
const prices = new MemoryPriceBook([
  {
    tenant: ctx.tenant,
    variantId: 'mug',
    priceList: 'retail',
    revision: 'p1',
    minQuantity: 1,
    unit: money(1200n, usd),
    expiresAt: hour,
  },
]);
const shipping = new MemoryShippingTable([
  {
    id: 'ground',
    tenant: ctx.tenant,
    zone: 'domestic',
    revision: 's1',
    charge: money(500n, usd),
    taxClass: 'freight',
    expiresAt: hour,
  },
]);
const salesTax = {
  component: 'sales',
  jurisdiction: 'state',
  bps: 800,
  inclusion: 'additional',
  method: 'invoice',
  rounding: 'halfEven',
} as const;
const tax = new MemoryRateTable([
  {
    tenant: ctx.tenant,
    zone: 'domestic',
    policy: 'standard',
    revision: 't1',
    expiresAt: hour,
    rates: [
      { ...salesTax, taxClass: 'goods' },
      { ...salesTax, taxClass: 'freight' },
    ],
  },
]);
```

## 2. Create the services

Every service reads and writes the same store, which commits each change atomically. Services keep no business state in memory, so you can run as many instances as you like against one store. The payment service talks to the processor; here that is a fake that approves every authorization. Its `authorization` option makes it decline or ask for a challenge instead, for testing those paths.

<!-- readme-test: continue -->

```ts
const store = new MemoryCommerceStore(clock);
const processor = new MemoryPaymentProcessor(clock);
const cart = new CartService(store, { clock });
const inventory = new InventoryService(store, clock);
const payments = new PaymentService(store, processor, clock);
const quotes = new QuoteEngine({ catalog, prices, shipping, tax, clock });
const orders = new OrderService({ store, payments, inventory, clock });
const checkout = new CheckoutService({ store, payments, inventory, clock, quotes, orders });
```

## 3. Stock the warehouse and fill a cart

Every write is a command. Its `key` makes it idempotent: sending the same command again returns the first result instead of applying it twice. Its `expected` field is the version of the record you are changing, 0 for a new one. If someone else changed the record first, the command fails with a `conflict` and changes nothing.

<!-- readme-test: continue -->

```ts
const command = (key: string, expected: number) => ({ ctx, key: id<'command'>(key), expected });

await inventory.adjust(
  command('receive-mugs', 0),
  { location: 'warehouse', sku: 'MUG-1' },
  10,
  signal,
);

await cart.apply(command('cart-create', 0), 'cart-1', { kind: 'create', currency: 'USD' }, signal);
const basket = await cart.apply(
  command('cart-add', 1),
  'cart-1',
  { kind: 'edit', edits: [{ kind: 'add', variantId: 'mug', quantity: 2 }] },
  signal,
);
console.log('cart', basket.version, basket.lines.length);
```

The cart is now at version 2 with one line: creating it was version 1, adding the mugs made it 2.

## 4. Price the cart

A checkout ties one cart to one purchase. Quoting asks the four providers for the current price, shipping and tax, and saves the result. The quote is immutable: if anything changes, you quote again.

<!-- readme-test: continue -->

```ts
await checkout.execute(
  command('checkout-create', 0),
  'order-1',
  { kind: 'create', cartId: 'cart-1' },
  signal,
);
const quoted = await checkout.execute(
  command('checkout-quote', 1),
  'order-1',
  {
    kind: 'quote',
    request: {
      ctx,
      cartId: 'cart-1',
      cartVersion: basket.version,
      lines: basket.lines,
      currency: usd,
      priceList: 'retail',
      rulesRevision: 'none',
      rules: [],
      zone: 'domestic',
      service: 'ground',
      taxPolicy: 'standard',
    },
  },
  signal,
);
const quote = await checkout.quoted(ctx, 'order-1', quoted.quoteDigest, signal);
if (!quote) throw new Error('The quote was replaced before it could be read');
console.log('payable', quote.totals.payable.minor);
```

This prints `payable 3132n`: two mugs at $12.00 and $5.00 shipping make $29.00, plus 8% sales tax of $2.32. `rules: []` applies no promotions; see the [promotion package](../packages/promotion/README.md) for discounts.

## 5. Accept the quote and complete the purchase

Accepting names the quote by its digest, so the buyer pays exactly the price they saw. It says which location ships each line and which stored card to charge. `vaultId` is the processor's token for the card: card numbers never pass through these packages.

<!-- readme-test: continue -->

```ts
const accepted = await checkout.execute(
  command('checkout-accept', 2),
  'order-1',
  {
    kind: 'accept',
    digest: quote.digest,
    allocations: [{ lineId: basket.lines[0]!.id, location: 'warehouse', quantity: 2 }],
    method: { tenant: ctx.tenant, account: 'merchant', vaultId: 'vm_test_card' },
  },
  signal,
);
console.log('accepted', accepted.state);

const completed = await checkout.resume(ctx, 'order-1', signal);
console.log('checkout', completed.state);
console.log('order', (await orders.load(ctx, 'order-1', signal))?.state);
console.log('payment', (await payments.load(ctx, 'order-1', signal))?.state);
```

The output is:

```text
accepted processing
checkout completed
order placed
payment authorized
```

Accepting locks the cart, holds the stock and records what remains to do, in one commit. It returns `processing`. `resume` then authorizes the payment and places the order. Each of those steps is saved before the next starts, so a crash at any point loses nothing: calling `resume` again, from any process, carries on where the last one stopped. In production a worker calls `checkout.recover` on a schedule to resume every checkout that was interrupted.

## 6. Shut down

Close services before the store and processor they share.

<!-- readme-test: continue -->

```ts
await Promise.all([
  checkout.close(),
  orders.close(),
  quotes.close(),
  payments.close(),
  inventory.close(),
  cart.close(),
]);
await Promise.all([processor.close(), store.close()]);
```

## Next steps

- Ship the order: the [order package](../packages/order/README.md) captures the payment, dispatches stock and handles cancellation and refunds.
- Store data for real: the [SQLite example](../examples/sqlite/README.md) implements the store on a database, and the store conformance suite in `@commerceworker/events/testing` checks your own.
- Read [Concepts](concepts.md) for the ideas every package shares: tenants, commands, the store, recovery and errors.
