import { type CartLimits, decodeCart, prepareCart } from '@commerceworker/cart';
import {
  type CommerceStore,
  checkedVersion,
  encodeCanonicalJson,
  type Mutation,
  mergeMutations,
  type Prepared,
} from '@commerceworker/events';
import type { InventoryService } from '@commerceworker/inventory';
import { verifiedSettlement } from '@commerceworker/order';
import { authorizationStop, type PaymentService, paymentReversed } from '@commerceworker/payment';
import { type Clock, type Context, checkAbort, id, requireValid } from '@commerceworker/util';
import { type Checkout, checkoutChange, entityKey, guard } from './checkout.ts';

export interface CheckoutCompensatorOptions {
  readonly store: CommerceStore;
  readonly inventory: Pick<InventoryService, 'load' | 'prepareSettlement'>;
  readonly payments: Pick<PaymentService, 'prepareStopAuthorization' | 'reverse'>;
  readonly clock: Clock;
  readonly cart: CartLimits;
}
export type StopTarget = 'failed' | 'expired' | 'cancelled';

/** Undoes a checkout's holds, cart lock and authorization, then settles its terminal state. */
export class CheckoutCompensator {
  #store: CommerceStore;
  #inventory: CheckoutCompensatorOptions['inventory'];
  #payments: CheckoutCompensatorOptions['payments'];
  #clock: Clock;
  #cart: CartLimits;
  constructor(o: CheckoutCompensatorOptions) {
    if (
      typeof o?.store?.load !== 'function' ||
      typeof o.inventory?.load !== 'function' ||
      typeof o.inventory.prepareSettlement !== 'function' ||
      typeof o.payments?.prepareStopAuthorization !== 'function' ||
      typeof o.payments.reverse !== 'function' ||
      typeof o.clock?.now !== 'function'
    )
      throw new TypeError('Invalid compensator dependency');
    this.#store = o.store;
    this.#inventory = o.inventory;
    this.#payments = o.payments;
    this.#clock = o.clock;
    this.#cart = o.cart;
  }
  /**
   * Stops a checkout. A checkout with no holds goes straight to `target`. A checkout holding stock
   * releases it, unlocks the cart and stops its authorization in one commit, then enters
   * `compensating` until the payment is reversed.
   */
  async stop(
    ctx: Context,
    x: Checkout,
    target: StopTarget,
    s: AbortSignal,
  ): Promise<Prepared<Checkout>> {
    checkAbort(s);
    const parts: Mutation[] = [];
    const pending = x.state === 'processing' || x.state === 'awaiting_action';
    requireValid(pending || x.state === 'draft' || x.state === 'quoted');
    if (pending) {
      const r = await this.#inventory.load(ctx, x.id, s);
      requireValid(r && r.checkoutId === x.id && !r.orderId);
      if (r.state === 'held')
        parts.push(
          (
            await verifiedSettlement(
              this.#store,
              this.#inventory,
              this.#clock,
              { ctx, expected: r.version, key: id('release') },
              { kind: 'release', id: x.id, checkoutId: x.id },
              s,
              r,
            )
          ).change,
        );
      else requireValid(r.state === 'expired' || r.state === 'released');
      const cartKey = entityKey('cart', x.cartId);
      const row = await this.#store.load(ctx, cartKey, s);
      checkedVersion(row, cartKey);
      requireValid(row && x.cartVersion !== null);
      const cart = decodeCart(row.value);
      requireValid(
        cart.id === x.cartId && cart.tenant === ctx.tenant && cart.version === row.version,
      );
      if (
        cart.status === 'locked' &&
        cart.checkoutId === x.id &&
        cart.quotedVersion === x.cartVersion
      ) {
        parts.push(
          prepareCart(
            ctx,
            x.cartId,
            row.version,
            row,
            { kind: 'unlock', checkoutId: x.id },
            this.#clock.now(),
            this.#cart,
          ).change,
        );
      } else {
        // The original lock has been released. Fence the observed cart while settling this checkout.
        requireValid(
          cart.version > x.cartVersion + 1 &&
            !(cart.status === 'converted' && cart.checkoutId === x.id),
        );
        parts.push(guard(ctx, 'cart', x.cartId, row.version));
      }
      if (x.attemptId) {
        const stop = await this.#payments.prepareStopAuthorization(ctx, x.attemptId, s);
        const supplied = encodeCanonicalJson(stop, { items: 65536 });
        const expected = await authorizationStop(this.#store, ctx, x.attemptId, s, x.id);
        requireValid(supplied === encodeCanonicalJson(expected, { items: 65536 }));
        if (expected) parts.push(expected);
      }
    }
    const result: Checkout = {
      ...x,
      state: pending ? 'compensating' : target,
      target: pending ? target : null,
      version: x.version + 1,
    };
    parts.push(checkoutChange(ctx, x, result, pending ? this.#clock.now() : null));
    return { result, change: mergeMutations(ctx, parts) };
  }
  /**
   * Reverses the payment of a compensating checkout. Returns the terminal transition once the
   * payment is reversed, or null while the processor has not yet confirmed the reversal.
   */
  async finish(ctx: Context, x: Checkout, s: AbortSignal): Promise<Prepared<Checkout> | null> {
    checkAbort(s);
    requireValid(x.state === 'compensating' && x.target);
    const p = x.attemptId ? await this.#payments.reverse(ctx, x.id, s) : null;
    checkAbort(s);
    if (p && !paymentReversed(p)) return null;
    const result: Checkout = { ...x, state: x.target, target: null, version: x.version + 1 };
    return {
      result,
      change: mergeMutations(ctx, [
        checkoutChange(ctx, x, result, null),
        guard(ctx, 'payment', x.id, p?.version ?? 0),
      ]),
    };
  }
}
