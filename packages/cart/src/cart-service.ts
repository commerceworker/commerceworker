import {
  type Command,
  type CommerceStore,
  checkedCommand,
  checkedVersion,
  type Page,
  runCommand,
  TimedStore,
  VersionConflictError,
} from '@commerce-primitives/events';
import {
  boundedList,
  type Clock,
  type Context,
  context,
  id,
  identifier,
  integer,
  requireValid,
  SystemClock,
} from '@commerce-primitives/util';
import {
  type Cart,
  type CartCommand,
  type CartLimits,
  cartCommand,
  decodeCart,
  prepareCart,
} from './cart.ts';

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

export class CartService {
  #store: TimedStore;
  #clock: Clock;
  #limits: CartLimits;
  #maxSweep: number;
  constructor(
    store: CommerceStore,
    options: CartLimits & {
      readonly storeTimeoutMs?: number;
      readonly timeoutMs?: number;
      readonly maxConcurrent?: number;
      readonly maxSweep?: number;
      readonly clock?: Clock;
    } = {},
  ) {
    if (
      typeof store?.load !== 'function' ||
      typeof store.commit !== 'function' ||
      typeof store.receipt !== 'function' ||
      (options.clock && typeof options.clock.now !== 'function')
    )
      throw new TypeError('Invalid cart dependency');

    this.#clock = options.clock ?? new SystemClock();
    this.#store = new TimedStore(
      store,
      this.#clock,
      options.storeTimeoutMs,
      options.maxConcurrent,
      options.timeoutMs,
    );
    this.#maxSweep = integer(options.maxSweep ?? 100);
    this.#limits = {
      maxLines: integer(options.maxLines ?? 100),
      maxEdits: integer(options.maxEdits ?? 100),
      maxQuantity: integer(options.maxQuantity ?? 9999),
      ttlMs: integer(options.ttlMs ?? 86400000),
    };
  }
  async load(input: Context, cartId: string, signal: AbortSignal): Promise<Cart | null> {
    const ctx = context(input),
      key = { kind: 'cart', id: identifier(cartId) };
    const row = await this.#store.load(ctx, key, signal);
    if (!row) return null;
    checkedVersion(row, key);
    const result = decodeCart(row.value, this.#limits);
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
            const cart = decodeCart(result, this.#limits);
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
  async expire(
    input: Context,
    after: string | null,
    limit: number,
    signal: AbortSignal,
  ): Promise<Page<string>> {
    const ctx = context(input);
    integer(limit, 1, this.#maxSweep);
    return this.#store.withinDeadline(async (active) => {
      const page = await this.#store.due(ctx, { queue: 'cart_expiry', after, limit }, active);
      const items: string[] = [];
      for (const key of boundedList(page.items, limit)) {
        requireValid(key.kind === 'cart');
        const cart = await this.load(ctx, key.id, active);
        if (cart?.status !== 'open' || this.#clock.now() < cart.expiresAt) continue;
        try {
          await this.#apply(
            { ctx, key: id('expire'), expected: cart.version },
            cart.id,
            { kind: 'expire' },
            active,
            'cart_expiry',
          );
          items.push(cart.id);
        } catch (error) {
          if (
            !(error instanceof VersionConflictError) ||
            (await this.load(ctx, cart.id, active))?.status === 'open'
          )
            throw error;
        }
      }
      return { items, next: page.next };
    }, signal);
  }
  close(signal?: AbortSignal): Promise<void> {
    return this.#store.close(signal);
  }
  [Symbol.asyncDispose](): Promise<void> {
    return this.#store.close();
  }
}
