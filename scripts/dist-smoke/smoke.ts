import { CartService } from '@commerceworker/cart';
import {
  MemoryCommerceStore,
  MemoryEventReader,
  testCommerceStore,
} from '@commerceworker/events/testing';
import { fulfillmentQuantities } from '@commerceworker/fulfillment';
import {
  availableStock,
  InventoryService,
  remainingReservationQuantity,
  verifyPurchaseStock,
} from '@commerceworker/inventory';
import { allocate, currency, decodeMoney, encodeMoney, parseMoney } from '@commerceworker/money';
import { MemoryPaymentProcessor, testPaymentProvider } from '@commerceworker/payment/testing';
import { QuoteEngine, quoteRequestDigest } from '@commerceworker/pricing';
import { type Context, id } from '@commerceworker/util';
import { ManualClock } from '@commerceworker/util/testing';
import { basket } from './basket.ts';
import { ENTRY_POINTS } from './entries.ts';
import { placeHold } from './place-hold.ts';
import { purchase } from './purchase.ts';
import { recoverCharge } from './recover-charge.ts';
import { shipOrder } from './ship-order.ts';
export async function smoke(): Promise<string[]> {
  for (const entry of Object.values(ENTRY_POINTS))
    if (!Object.keys(entry).length) throw Error('Empty entry');
  const quantities = fulfillmentQuantities([
    { lineId: 'book', location: 'east', quantity: 2 },
    { lineId: 'book', location: 'west', quantity: 1 },
  ]);
  if (quantities.get('book') !== 3) throw Error('Split shipment quantity');
  if (remainingReservationQuantity({ quantity: 5, consumed: 2, released: 1 }) !== 2)
    throw Error('Remaining reservation quantity');
  verifyPurchaseStock(
    { tenant: 'shop', lines: [{ kind: 'physical', id: 'item', sku: 'book', quantity: 2 }] },
    {
      tenant: 'shop',
      slices: ['east', 'west'].map((location) => ({
        location,
        lineId: 'item',
        sku: 'book',
        quantity: 1,
      })),
    },
  );
  await recoverCharge(new AbortController().signal);
  const amount = parseMoney('1.01', currency('USD'));
  const shares = allocate(decodeMoney(encodeMoney(amount)), [
    { id: 'B', weight: 1n },
    { id: 'A', weight: 1n },
  ]);
  if (shares[1]?.amount.minor !== 51n) throw Error('Allocation');
  const store = new MemoryCommerceStore(new ManualClock());
  await testCommerceStore(async (_signal, limits) => {
    const suiteClock = new ManualClock();
    const suiteStore = new MemoryCommerceStore(suiteClock, limits);
    return {
      first: suiteStore,
      second: suiteStore,
      reader: new MemoryEventReader(suiteStore),
      now: () => suiteClock.now(),
      advance: (ms) => suiteClock.advance(ms),
      advanceDuringCommit: (ms) => suiteClock.advanceAfterNextRead(ms),
      close: (s) => suiteStore.close(s),
    };
  }, new AbortController().signal);
  const ctx: Context = { tenant: id('phase3'), correlation: id('smoke') },
    signal = new AbortController().signal;
  const clock = new ManualClock();
  await testPaymentProvider(() => new MemoryPaymentProcessor(clock), signal);
  const cart = new CartService(store, { clock }),
    inventory = new InventoryService(store, clock);
  await cart.apply(
    { ctx, key: id('create'), expected: 0 },
    'cart',
    { kind: 'create', currency: 'USD' },
    signal,
  );
  await cart.apply(
    { ctx, key: id('edit'), expected: 1 },
    'cart',
    { kind: 'edit', edits: [{ kind: 'add', variantId: 'book', quantity: 1 }] },
    signal,
  );
  await inventory.adjust(
    { ctx, key: id('seed'), expected: 0 },
    { location: 'west', sku: 'book' },
    1,
    signal,
  );
  await placeHold(
    store,
    inventory,
    clock,
    { ctx, key: id('accept'), expected: 2 },
    'cart',
    'checkout',
    'west',
    signal,
  );
  const stock = await inventory.level(ctx, { location: 'west', sku: 'book' }, signal);
  if (
    stock?.held !== 1 ||
    availableStock(stock) !== 0 ||
    (await cart.load(ctx, 'cart', signal))?.status !== 'locked'
  )
    throw Error('Atomic cart reservation');
  await cart.close();
  await inventory.close();
  await store.close();
  const { options, request } = basket();
  const engine = new QuoteEngine(options);
  const quote = await engine.quote(request, new AbortController().signal);
  if (quote.inputDigest !== (await quoteRequestDigest(request, signal)))
    throw Error('Quote request digest');
  if (quote.totals.payable.minor !== 369n) throw Error('Quote reconciliation');
  const shipment = await engine.quote(
    { ...request, lines: [{ ...request.lines[0]!, quantity: 2 }] },
    signal,
  );
  await shipOrder(request.ctx, options.clock, shipment, signal);
  await engine.close();
  await purchase(options, request, signal);
  return [
    'payment adapter submission deadlines',
    'paid checkout recovery and atomic placement',
    'two partial shipments and immutable order history',
    'payment recovery and webhook rotation',
    'atomic cart and stock reservation',
    'mixed-tax quote',
    'entry points',
    'minor-unit wire round trip',
    'atomic commit and replay',
  ];
}
