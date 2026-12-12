import { type CartCommand, prepareCart } from '@commerceworker/cart';
import {
  type Command,
  type CommerceStore,
  checkedCommand,
  mergeMutations,
  runCommand,
} from '@commerceworker/events';
import type { InventoryService } from '@commerceworker/inventory';
import { type Clock, identifier, natural, requireValid } from '@commerceworker/util';

// This fixture uses one physical variant, identified by its variant ID as the SKU.
export async function placeHold(
  store: CommerceStore,
  inventory: InventoryService,
  clock: Clock,
  input: Command,
  cartId: string,
  checkoutId: string,
  location: string,
  signal: AbortSignal,
): Promise<Readonly<{ reservationId: string; cartVersion: number }>> {
  const c = checkedCommand(input);
  const cartKey = { kind: 'cart', id: identifier(cartId) },
    target = { kind: 'checkout', id: identifier(checkoutId) };
  identifier(location);
  const action: CartCommand = { kind: 'lock', checkoutId, quotedVersion: c.expected };
  return runCommand(
    store,
    c,
    target,
    { cartId, checkoutId, location },
    async (s) => {
      const cart = prepareCart(
        c.ctx,
        cartId,
        c.expected,
        await store.load(c.ctx, cartKey, s),
        action,
        clock.now(),
      );
      const reservation = await inventory.prepareReserve(
        { ...c, expected: 0 },
        {
          id: checkoutId,
          checkoutId,
          lines: cart.result.lines.map((l) => ({
            kind: 'physical',
            lineId: l.id,
            quantity: l.quantity,
            sku: l.variantId,
            location,
          })),
        },
        s,
      );
      return {
        change: mergeMutations(c.ctx, [cart.change, reservation.change]),
        result: { reservationId: reservation.result.id, cartVersion: cart.result.version },
      };
    },
    (v) => {
      requireValid(v.reservationId === checkoutId);
      return { reservationId: identifier(v.reservationId), cartVersion: natural(v.cartVersion, 1) };
    },
    signal,
    'checkout_hold',
  );
}
