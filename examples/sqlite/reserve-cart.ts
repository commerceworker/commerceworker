import { CartService } from '@commerce-primitives/cart';
import { InventoryService } from '@commerce-primitives/inventory';
import { type Context, id, SystemClock } from '@commerce-primitives/util';
import { placeHold } from '../reservations/place-hold.ts';
import { SqliteCommerceStore } from './sqlite-store.ts';

export async function reserveCart(file: string, signal: AbortSignal) {
  const ctx: Context = { tenant: id('merchant'), correlation: id('demo') };
  const command = (name: string, expected: number) => ({ ctx, key: id<'command'>(name), expected });
  await using clock = new SystemClock();
  {
    await using store = new SqliteCommerceStore(file);
    await using carts = new CartService(store, { clock });
    await using inventory = new InventoryService(store, clock);
    await carts.apply(command('create', 0), 'cart', { kind: 'create', currency: 'USD' }, signal);
    await carts.apply(
      command('add', 1),
      'cart',
      { kind: 'edit', edits: [{ kind: 'add', variantId: 'book', quantity: 1 }] },
      signal,
    );
    await inventory.adjust(command('receive', 0), { location: 'west', sku: 'book' }, 1, signal);
    await placeHold(
      store,
      inventory,
      clock,
      command('reserve', 2),
      'cart',
      'checkout',
      'west',
      signal,
    );
  }
  await using reopened = new SqliteCommerceStore(file);
  await using carts = new CartService(reopened, { clock });
  await using inventory = new InventoryService(reopened, clock);
  const cart = await carts.load(ctx, 'cart', signal),
    stock = await inventory.level(ctx, { location: 'west', sku: 'book' }, signal),
    reservation = await inventory.load(ctx, 'checkout', signal);
  return {
    cart: cart?.status,
    cartVersion: cart?.version,
    stockHeld: stock?.held,
    reservation: reservation?.state,
  };
}
if (import.meta.main) {
  const file = process.argv[2];
  if (!file) throw new TypeError('Pass a path to a dedicated SQLite demo file');
  console.log(await reserveCart(file, new AbortController().signal));
}
