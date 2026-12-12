import { type CartLimits, decodeCart } from '@commerceworker/cart';
import {
  type CommerceStore,
  checkedVersion,
  type Mutation,
  mergeMutations,
  writeEntity,
} from '@commerceworker/events';
import { encodeQuotePayload, type OrderService, readQuotePayload } from '@commerceworker/order';
import {
  type Quote,
  type QuoteEngine,
  type QuoteRequest,
  quoteDigest,
  quoteRequestDigest,
} from '@commerceworker/pricing';
import {
  CapacityError,
  type Context,
  checkAbort,
  integer,
  requireValid,
} from '@commerceworker/util';
import { type Checkout, chargeComponents, entityKey, guard } from './checkout.ts';

export interface QuoteStoreOptions {
  readonly store: CommerceStore;
  readonly quotes: Pick<QuoteEngine, 'quote'>;
  /** The payment limit a paid quote's charge components must fit. */
  readonly payments: { readonly maxComponents: number };
  /** The order service whose placement limits a quote must fit before payment. */
  readonly orders: Pick<OrderService, 'checkQuote'>;
  readonly cart: Required<Pick<CartLimits, 'maxLines' | 'maxQuantity'>>;
  readonly maxRules: number;
  readonly snapshotBytes: number;
}
/** A priced offer, and the mutation that saves it while fencing the cart revision it priced. */
export interface PricedQuote {
  readonly digest: string;
  readonly cartVersion: number;
  readonly validUntil: number;
  readonly change: Mutation;
}

/** Prices a checkout's cart and persists or reads back the exact quote wire the engine signed. */
const historicalQuoteBytes = 1048576;
export class QuoteStore {
  #store: CommerceStore;
  #quotes: Pick<QuoteEngine, 'quote'>;
  #payments: { readonly maxComponents: number };
  #orders: Pick<OrderService, 'checkQuote'>;
  #lines: number;
  #quantity: number;
  #rules: number;
  #bytes: number;
  constructor(o: QuoteStoreOptions) {
    if (
      typeof o?.quotes?.quote !== 'function' ||
      typeof o.store?.load !== 'function' ||
      typeof o.orders?.checkQuote !== 'function'
    )
      throw new TypeError('Invalid quote store dependency');
    this.#store = o.store;
    this.#quotes = o.quotes;
    this.#payments = o.payments;
    this.#orders = o.orders;
    this.#lines = integer(o.cart.maxLines);
    this.#quantity = integer(o.cart.maxQuantity);
    this.#rules = integer(o.maxRules);
    this.#bytes = integer(o.snapshotBytes);
  }
  /**
   * Reads the stored offer for a checkout. Returns null when the stored wire belongs to a
   * different digest than the checkout revision expects, as after a concurrent requote.
   */
  async read(ctx: Context, x: Checkout, signal: AbortSignal): Promise<Quote | null> {
    checkAbort(signal);
    const k = entityKey('checkout_quote', x.id),
      row = await this.#store.load(ctx, k, signal);
    checkedVersion(row, k);
    requireValid(
      row &&
        typeof row.value.wire === 'string' &&
        row.value.wire.length <= historicalQuoteBytes &&
        x.quoteDigest,
    );
    const wire = row.value.wire;
    if ((await quoteDigest(wire, signal, historicalQuoteBytes)) !== x.quoteDigest) return null;
    const { quote } = readQuotePayload(wire, x.quoteDigest, historicalQuoteBytes);
    requireValid(
      quote.tenant === ctx.tenant &&
        quote.cartId === x.cartId &&
        quote.cartVersion === x.cartVersion,
    );
    return quote;
  }
  /** Prices the current cart for a draft or quoted checkout and prepares the quote write. */
  async price(
    ctx: Context,
    x: Checkout,
    request: QuoteRequest,
    signal: AbortSignal,
  ): Promise<PricedQuote> {
    checkAbort(signal);
    requireValid((x.state === 'draft' || x.state === 'quoted') && request.cartId === x.cartId);
    const cartKey = entityKey('cart', x.cartId),
      row = await this.#store.load(ctx, cartKey, signal);
    checkedVersion(row, cartKey, request.cartVersion);
    requireValid(row);
    const cart = decodeCart(row.value, { maxLines: this.#lines, maxQuantity: this.#quantity });
    requireValid(
      cart.id === x.cartId &&
        cart.tenant === ctx.tenant &&
        cart.version === row.version &&
        cart.currency === request.currency &&
        cart.status === 'open' &&
        cart.lines.length === request.lines.length,
    );
    const indexed = new Map(cart.lines.map((l) => [l.id, l]));
    for (const l of request.lines) {
      const line = indexed.get(l.id);
      requireValid(line?.variantId === l.variantId && line.quantity === l.quantity);
    }
    const expectedDigest = await quoteRequestDigest(
      request,
      signal,
      this.#lines,
      this.#rules,
      this.#quantity,
    );
    const offered = await this.#quotes.quote(structuredClone(request), signal);
    checkAbort(signal);
    const { wire, digest } = await encodeQuotePayload(offered, this.#bytes, signal);
    const { quote: q } = readQuotePayload(wire, digest, this.#bytes);
    await this.#orders.checkQuote(q, signal);
    if (
      q.totals.payable.minor > 0n &&
      chargeComponents(q, this.#lines).length > this.#payments.maxComponents
    )
      throw new CapacityError();
    requireValid(
      q.inputDigest === expectedDigest &&
        q.tenant === ctx.tenant &&
        q.cartId === cart.id &&
        q.cartVersion === cart.version &&
        q.currency === cart.currency &&
        q.priceList === request.priceList &&
        q.zone === request.zone &&
        q.taxPolicy === request.taxPolicy &&
        q.rulesRevision === request.rulesRevision &&
        (q.service?.id ?? null) === (request.offer ?? request.service) &&
        (q.service?.service ?? q.service?.id ?? null) === request.service &&
        q.lines.length === cart.lines.length,
    );
    for (const line of q.lines) {
      const item = indexed.get(line.id);
      requireValid(item && item.variantId === line.variantId && item.quantity === line.quantity);
    }
    const qk = entityKey('checkout_quote', x.id),
      old = await this.#store.load(ctx, qk, signal);
    checkedVersion(old, qk);
    return {
      digest,
      cartVersion: cart.version,
      validUntil: q.expiresAt,
      change: mergeMutations(ctx, [
        guard(ctx, 'cart', x.cartId, cart.version),
        writeEntity(ctx, qk, old?.version ?? 0, { wire }, 'checkout.quote_saved', { digest }),
      ]),
    };
  }
}
