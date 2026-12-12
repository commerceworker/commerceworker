import {
  type Command,
  type CommerceStore,
  checkedCommand,
  checkedVersion,
  type DueBackoff,
  type DueFailure,
  deferDue,
  type Page,
  runCommand,
  TimedStore,
  VersionConflictError,
} from '@commerceworker/events';
import {
  boundedList,
  type Clock,
  type Context,
  checkAbort,
  context,
  id,
  identifier,
  integer,
  natural,
  requireValid,
  SystemClock,
  safeDiagnostic,
} from '@commerceworker/util';
import { type Cart, type CartCommand, cartCommand, decodeCart, prepareCart } from './cart.ts';
import { type CartLimits, checkedCartLimits } from './cart-limits.ts';

/** One cart an expiry sweep could not process. */
export type ExpiryFailure = DueFailure;

function verifyResult(cart: Cart, action: CartCommand): void {
  switch (action.kind) {
    case 'create':
      requireValid(
        cart.version === 1 &&
          cart.status === 'open' &&
          cart.currency === action.currency &&
          cart.highWater === 0,
      );
      break;
    case 'edit': {
      requireValid(cart.status === 'open');
      const lines = new Map(cart.lines.map((line) => [line.id, line]));
      let lastAdded = cart.highWater;
      for (let i = action.edits.length - 1; i >= 0; i--) {
        const edit = action.edits[i]!;
        if (edit.kind === 'add') {
          const line = lines.get(String(lastAdded--));
          requireValid(
            line && line.variantId === edit.variantId && line.quantity === edit.quantity,
          );
        } else if (edit.kind === 'set')
          requireValid(lines.get(edit.lineId)?.quantity === edit.quantity);
        else requireValid(!lines.has(edit.lineId));
      }
      break;
    }
    case 'lock':
      requireValid(
        cart.status === 'locked' &&
          cart.checkoutId === action.checkoutId &&
          cart.quotedVersion === action.quotedVersion,
      );
      break;
    case 'convert':
      requireValid(cart.status === 'converted' && cart.checkoutId === action.checkoutId);
      break;
    case 'unlock':
      requireValid(cart.status === 'open' || cart.status === 'expired');
      break;
    case 'expire':
      requireValid(cart.status === 'expired');
      break;
    case 'cancel':
      requireValid(cart.status === 'cancelled');
      break;
  }
}

/** A page of expired cart IDs plus the carts this page could not expire. */
export interface CartExpiryPage extends Page<string> {
  readonly failures: readonly ExpiryFailure[];
}
export interface CartServiceOptions extends CartLimits {
  readonly storeTimeoutMs?: number;
  readonly timeoutMs?: number;
  readonly maxConcurrent?: number;
  /** Largest expiry page. Default 100, at most 1,000. */
  readonly maxSweep?: number;
  /** Consecutive failed expiry attempts before a cart leaves the queue. Default 8, at most 100. */
  readonly maxExpiryFailures?: number;
  /** First retry delay after a failed expiry attempt; doubles per failure. Default 60,000 ms. */
  readonly expiryBackoffMs?: number;
  readonly clock?: Clock;
}
const serviceKeys = [
  'storeTimeoutMs',
  'timeoutMs',
  'maxConcurrent',
  'maxSweep',
  'maxExpiryFailures',
  'expiryBackoffMs',
  'clock',
];

export class CartService {
  #store: TimedStore;
  #clock: Clock;
  #limits: Required<CartLimits>;
  #maxSweep: number;
  #backoff: DueBackoff;
  constructor(store: CommerceStore, options: CartServiceOptions = {}) {
    if (
      typeof store?.load !== 'function' ||
      typeof store.commit !== 'function' ||
      typeof store.receipt !== 'function' ||
      typeof store.due !== 'function' ||
      options === null ||
      typeof options !== 'object' ||
      (options.clock && typeof options.clock.now !== 'function')
    )
      throw new TypeError('Invalid cart dependency');
    const { storeTimeoutMs, timeoutMs, maxConcurrent, maxSweep, clock, ...rest } = options;
    const limits: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rest))
      if (!serviceKeys.includes(key)) limits[key] = value;
    this.#limits = checkedCartLimits(limits);
    this.#maxSweep = integer(maxSweep ?? 100, 1, 1000);
    this.#backoff = {
      maxFailures: integer(options.maxExpiryFailures ?? 8, 1, 100),
      backoffMs: integer(options.expiryBackoffMs ?? 60_000, 1, 86_400_000),
    };
    this.#clock = clock ?? new SystemClock();
    this.#store = new TimedStore(store, this.#clock, storeTimeoutMs, maxConcurrent, timeoutMs);
  }
  async load(input: Context, cartId: string, signal: AbortSignal): Promise<Cart | null> {
    checkAbort(signal);
    const ctx = context(input),
      key = { kind: 'cart', id: identifier(cartId) };
    const row = await this.#store.load(ctx, key, signal);
    checkAbort(signal);
    if (!row) return null;
    checkedVersion(row, key);
    const result = decodeCart(row.value);
    requireValid(
      result.tenant === ctx.tenant && result.id === key.id && result.version === row.version,
    );
    return result;
  }
  async apply(
    input: Command,
    cartId: string,
    action: CartCommand,
    signal: AbortSignal,
  ): Promise<Cart> {
    return this.#apply(input, cartId, action, signal, 'cart');
  }
  async #apply(
    input: Command,
    cartId: string,
    action: CartCommand,
    signal: AbortSignal,
    namespace: string,
  ): Promise<Cart> {
    checkAbort(signal);
    const c = checkedCommand(input),
      key = { kind: 'cart', id: identifier(cartId) },
      a = cartCommand(action, this.#limits);
    return this.#store.withinDeadline(
      (active) =>
        runCommand(
          this.#store,
          c,
          key,
          a,
          async (s) =>
            prepareCart(
              c.ctx,
              key.id,
              c.expected,
              await this.#store.load(c.ctx, key, s),
              a,
              this.#clock.now(),
              this.#limits,
            ),
          (result) => {
            const cart = decodeCart(result);
            requireValid(
              cart.id === key.id && cart.tenant === c.ctx.tenant && cart.version === c.expected + 1,
            );
            verifyResult(cart, a);
            return cart;
          },
          active,
          namespace,
        ),
      signal,
    );
  }
  async #expireOne(ctx: Context, cartId: string, signal: AbortSignal): Promise<boolean> {
    const cart = await this.load(ctx, cartId, signal);
    if (cart?.status !== 'open' || this.#clock.now() < cart.expiresAt) return false;
    try {
      await this.#apply(
        { ctx, key: id('expire'), expected: cart.version },
        cart.id,
        { kind: 'expire' },
        signal,
        'cart_expiry',
      );
      return true;
    } catch (error) {
      if (
        error instanceof VersionConflictError &&
        (await this.load(ctx, cart.id, signal))?.status !== 'open'
      )
        return false;
      throw error;
    }
  }
  /**
   * Expires one page of due carts. A cart that fails is reported in `failures`, its due entry
   * moves later, and the page still advances. After `maxExpiryFailures` consecutive failures the
   * cart leaves the queue and a parked `cart_expiry_failure` record remains for reconciliation.
   * Cancellation stops the page and rejects.
   */
  async expire(
    input: Context,
    after: string | null,
    limit: number,
    signal: AbortSignal,
  ): Promise<CartExpiryPage> {
    checkAbort(signal);
    const ctx = context(input);
    natural(limit, 1, this.#maxSweep);
    return this.#store.withinDeadline(async (active) => {
      const page = await this.#store.due(ctx, { queue: 'cart_expiry', after, limit }, active);
      checkAbort(active);
      const items: string[] = [];
      const failures: DueFailure[] = [];
      for (const key of boundedList(page.items, limit)) {
        requireValid(key?.kind === 'cart');
        const cartId = identifier(key.id);
        try {
          if (await this.#expireOne(ctx, cartId, active)) items.push(cartId);
        } catch (error) {
          checkAbort(active);
          const { code } = safeDiagnostic(error);
          if (code === 'aborted') throw error;
          failures.push({ id: cartId, code });
          try {
            await deferDue(
              this.#store,
              ctx,
              { kind: 'cart', id: cartId },
              'cart_expiry',
              code,
              natural(this.#clock.now()),
              this.#backoff,
              (value) => {
                const status = (value as { status?: unknown } | null)?.status;
                return status === 'converted' || status === 'expired' || status === 'cancelled';
              },
              active,
            );
          } catch (deferral) {
            // The failure is already reported; a lost deferral is retried on the next sweep.
            checkAbort(active);
            if (safeDiagnostic(deferral).code === 'aborted') throw deferral;
          }
        }
      }
      return { items, failures, next: page.next };
    }, signal);
  }
  close(signal?: AbortSignal): Promise<void> {
    return this.#store.close(signal);
  }
  [Symbol.asyncDispose](): Promise<void> {
    return this.#store.close();
  }
}
