import { type CartLimits, decodeCart, prepareCart } from '@commerceworker/cart';
import {
  type Command,
  type CommerceStore,
  checkedCommand,
  checkedVersion,
  commandDigest,
  encodeCanonicalJson,
  type Json,
  mergeMutations,
  type Prepared,
  runCommand,
  TimedStore,
  VersionConflictError,
  writeEntity,
} from '@commerceworker/events';
import { type InventoryService, verifyPreparedHold } from '@commerceworker/inventory';
import { type OrderService, verifyCheckoutPlacement } from '@commerceworker/order';
import {
  type PaymentService,
  paymentAttemptId,
  verifyPreparedAuthorization,
} from '@commerceworker/payment';
import { normalizeQuoteRequest, type Quote, type QuoteEngine } from '@commerceworker/pricing';
import {
  type Clock,
  CommerceError,
  type Context,
  checkAbort,
  context,
  fields,
  id,
  identifier,
  integer,
  natural,
  requireValid,
} from '@commerceworker/util';
import {
  acceptInput,
  authorizationCommand,
  CHECKOUT_RECOVERY_QUEUE,
  type Checkout,
  type CheckoutCommand,
  type CheckoutResult,
  chargeComponents,
  checkoutAt,
  checkoutChange,
  guard,
  holdLines,
  entityKey as key,
} from './checkout.ts';
import { CheckoutCompensator } from './checkout-compensator.ts';
import {
  CheckoutRecovery,
  type CheckoutRecoveryPage,
  type CheckoutRecoveryStatus,
} from './checkout-recovery.ts';
import { QuoteStore } from './quote-store.ts';

export interface CheckoutOptions {
  readonly store: CommerceStore;
  readonly quotes: Pick<QuoteEngine, 'quote'>;
  readonly payments: PaymentService;
  readonly inventory: InventoryService;
  readonly orders: OrderService;
  readonly clock: Clock;
  readonly cartLimits?: CartLimits;
  /** Discount rules per quote request. 1 to 1000, default 32. */
  readonly maxRules?: number;
  /** Physical allocation slices per acceptance. 1 to 1000, default 100. */
  readonly maxSlices?: number;
  /** Encoded quote bytes. 1 KiB to 1 MiB, default 128 KiB. Keep it under the store's snapshot limit. */
  readonly snapshotBytes?: number;
  /** Checkout lifetime. 1 second to 24 hours, default 15 minutes. */
  readonly ttlMs?: number;
  /** Pending payment poll interval. 1 second to 1 hour and at most `ttlMs`, default 30 seconds. */
  readonly pollMs?: number;
  /** Checkouts per recovery page. 1 to 1000, default 200. */
  readonly maxPage?: number;
  /** Consecutive recovery failures before a checkout is parked. 1 to 100, default 8. */
  readonly maxRecoveryFailures?: number;
  /** Longest recovery backoff. `pollMs` to 24 hours, default 1 hour. */
  readonly maxBackoffMs?: number;
  readonly concurrency?: number;
  readonly timeoutMs?: number;
  readonly storeTimeoutMs?: number;
}
const LIMITS = {
  maxRules: [1, 1000, 32],
  maxSlices: [1, 1000, 100],
  snapshotBytes: [1024, 1048576, 131072],
  ttlMs: [1000, 86400000, 900000],
  pollMs: [1000, 3600000, 30000],
  maxPage: [1, 1000, 200],
  maxRecoveryFailures: [1, 100, 8],
  maxBackoffMs: [1000, 86400000, 3600000],
} as const satisfies Record<string, readonly [number, number, number]>;
const DEPENDENCIES = ['store', 'quotes', 'payments', 'inventory', 'orders', 'clock'] as const;
const TIMING = ['concurrency', 'timeoutMs', 'storeTimeoutMs'] as const;
const CART_KEYS = ['maxLines', 'maxQuantity', 'maxEdits', 'ttlMs'] as const;
const encode = (value: unknown): string =>
  JSON.stringify(value, (_, v: unknown) => (typeof v === 'bigint' ? String(v) : v));
function knownKeys(value: object, allowed: readonly string[], name: string): void {
  for (const k of Reflect.ownKeys(value))
    if (typeof k !== 'string' || !allowed.includes(k))
      throw new TypeError(`Unknown ${name} option ${String(k)}`);
}
function limit(o: CheckoutOptions, name: keyof typeof LIMITS): number {
  const [min, max, fallback] = LIMITS[name];
  return integer(o[name] ?? fallback, min, max);
}
/** A line limit the dependency declares, when it declares one. */
function declaredLimit(dependency: object, name: string): number | null {
  const value: unknown = Reflect.get(dependency, name);
  return typeof value === 'number' ? value : null;
}

/**
 * Coordinates a purchase: it validates commands and composes the quote store, acceptance,
 * compensation, placement and recovery into atomic commits.
 */
export class CheckoutService {
  #store: TimedStore;
  #quoteStore: QuoteStore;
  #compensator: CheckoutCompensator;
  #recovery: CheckoutRecovery;
  #inventory: InventoryService;
  #holdPolicy: InventoryService['holdPolicy'];
  #payments: PaymentService;
  #orders: OrderService;
  #clock: Clock;
  #cart: { maxLines: number; maxQuantity: number };
  #rules: number;
  #slices: number;
  #ttl: number;
  #poll: number;
  constructor(o: CheckoutOptions) {
    if (o === null || typeof o !== 'object') throw new TypeError('Invalid checkout options');
    knownKeys(o, [...DEPENDENCIES, ...TIMING, ...Object.keys(LIMITS), 'cartLimits'], 'checkout');
    if (
      typeof o.quotes?.quote !== 'function' ||
      typeof o.payments?.prepareAuthorization !== 'function' ||
      typeof o.payments.reverse !== 'function' ||
      typeof o.payments.reconcile !== 'function' ||
      typeof o.payments.prepareStopAuthorization !== 'function' ||
      typeof o.payments.load !== 'function' ||
      typeof o.inventory?.load !== 'function' ||
      typeof o.inventory.prepareSettlement !== 'function' ||
      typeof o.inventory?.prepareReserve !== 'function' ||
      typeof o.orders?.preparePlacement !== 'function' ||
      typeof o.orders.checkQuote !== 'function' ||
      typeof o.clock?.now !== 'function'
    )
      throw new TypeError('Invalid checkout dependency');
    if (o.cartLimits !== undefined) {
      if (o.cartLimits === null || typeof o.cartLimits !== 'object')
        throw new TypeError('Invalid cart limits');
      knownKeys(o.cartLimits, CART_KEYS, 'cart limit');
    }
    integer(o.payments.maxComponents);
    integer(o.payments.retentionMs);
    this.#inventory = o.inventory;
    const policy = o.inventory.holdPolicy;
    this.#holdPolicy = {
      ttlMs: integer(policy?.ttlMs ?? 900000, 1, 2592000000),
      maxKeys: integer(policy?.maxKeys ?? 100, 1, 500),
      maxLiveSlices: integer(policy?.maxLiveSlices ?? 500, 1, 600),
    };
    this.#payments = o.payments;
    this.#orders = o.orders;
    this.#clock = o.clock;
    this.#cart = {
      maxLines: integer(o.cartLimits?.maxLines ?? 100, 1, 500),
      maxQuantity: integer(o.cartLimits?.maxQuantity ?? 9999, 1, 1000000),
    };
    this.#rules = limit(o, 'maxRules');
    this.#slices = limit(o, 'maxSlices');
    this.#ttl = limit(o, 'ttlMs');
    this.#poll = limit(o, 'pollMs');
    const bytes = limit(o, 'snapshotBytes'),
      page = limit(o, 'maxPage'),
      failures = limit(o, 'maxRecoveryFailures'),
      backoff = limit(o, 'maxBackoffMs');
    if (this.#poll > this.#ttl) throw new RangeError('pollMs exceeds ttlMs');
    if (backoff < this.#poll) throw new RangeError('maxBackoffMs is below pollMs');
    // Each slice, or each line of an all-digital hold, becomes one reservation line.
    const lines = declaredLimit(o.inventory, 'maxLines');
    if (lines !== null && Math.max(this.#slices, this.#cart.maxLines) > lines)
      throw new RangeError('Checkout lines exceed the inventory line limit');
    this.#store = new TimedStore(o.store, o.clock, o.storeTimeoutMs, o.concurrency, o.timeoutMs);
    this.#quoteStore = new QuoteStore({
      store: this.#store,
      quotes: o.quotes,
      payments: o.payments,
      orders: o.orders,
      cart: this.#cart,
      maxRules: this.#rules,
      snapshotBytes: bytes,
    });
    this.#compensator = new CheckoutCompensator({
      store: this.#store,
      inventory: o.inventory,
      payments: o.payments,
      clock: o.clock,
      cart: this.#cart,
    });
    this.#recovery = new CheckoutRecovery({
      store: this.#store,
      clock: o.clock,
      checkouts: this,
      maxPage: page,
      pollMs: this.#poll,
      maxBackoffMs: backoff,
      maxFailures: failures,
    });
  }
  async load(input: Context, checkoutId: string, s: AbortSignal): Promise<Checkout | null> {
    checkAbort(s);
    const ctx = context(input),
      k = key('checkout', checkoutId),
      row = await this.#store.load(ctx, k, s);
    checkedVersion(row, k);
    if (!row) return null;
    const checkout = checkoutAt(row.value, ctx, checkoutId, row.version);
    if (checkout.attemptId !== null)
      requireValid(
        checkout.attemptId === (await paymentAttemptId(authorizationCommand(ctx), checkoutId, s)),
      );
    return checkout;
  }
  /** Reads the offer for this checkout revision. A concurrent requote is a version conflict. */
  async #quote(ctx: Context, x: Checkout, s: AbortSignal): Promise<Quote> {
    const quote = await this.#quoteStore.read(ctx, x, s);
    if (quote) return quote;
    const current = await this.load(ctx, x.id, s);
    if (current && current.version > x.version && current.quoteDigest !== x.quoteDigest)
      throw new VersionConflictError();
    throw new CommerceError('invalid');
  }
  /**
   * Returns the saved offer. Pass the digest the buyer saw as `expectedDigest`, or null to read
   * the current offer; a different current digest is a version conflict.
   */
  async quoted(
    input: Context,
    checkoutId: string,
    expectedDigest: string | null,
    signal: AbortSignal,
  ): Promise<Quote> {
    checkAbort(signal);
    requireValid(
      expectedDigest === null ||
        (typeof expectedDigest === 'string' && /^[a-f0-9]{64}$/.test(expectedDigest)),
    );
    const ctx = context(input);
    return this.#store.withinDeadline(async (s) => {
      const x = await this.load(ctx, checkoutId, s);
      requireValid(x);
      if (expectedDigest !== null && expectedDigest !== x.quoteDigest)
        throw new VersionConflictError();
      return this.#quote(ctx, x, s);
    }, signal);
  }
  async execute(
    input: Command,
    checkoutId: string,
    action: CheckoutCommand,
    signal: AbortSignal,
  ): Promise<Checkout> {
    checkAbort(signal);
    const c = checkedCommand(input),
      ctx = c.ctx,
      k = key('checkout', checkoutId);
    let a: CheckoutCommand, business: Json;
    let expectedAttempt: string | null = null;
    // Check the command's shape before reading its discriminant; each case narrows its fields.
    fields(action, ['kind', 'cartId', 'request', 'digest', 'allocations', 'method']);
    switch (action.kind) {
      case 'quote': {
        fields(action, ['kind', 'request']);
        const request = normalizeQuoteRequest(
          action.request,
          this.#cart.maxLines,
          this.#rules,
          this.#cart.maxQuantity,
        );
        requireValid(request.ctx.tenant === ctx.tenant);
        a = { kind: 'quote', request: { ...request, ctx } };
        const { ctx: _, ...details } = request;
        business = { kind: 'quote', input: encode(details) };
        break;
      }
      case 'accept':
        a = acceptInput(action, ctx, this.#slices);
        if (a.method)
          expectedAttempt = await paymentAttemptId(authorizationCommand(ctx), checkoutId, signal);
        business = {
          kind: 'accept',
          hash: await commandDigest(a, signal, { items: this.#slices * 6 + 50 }),
        };
        break;
      case 'create':
        fields(action, ['kind', 'cartId']);
        a = { kind: 'create', cartId: identifier(action.cartId) };
        business = a;
        break;
      default:
        fields(action, ['kind']);
        requireValid(action.kind === 'cancel');
        a = { kind: 'cancel' };
        business = a;
    }
    return this.#store.withinDeadline(
      (s) =>
        runCommand(
          this.#store,
          c,
          k,
          business,
          async (active) => {
            const x = await this.load(ctx, checkoutId, active);
            if ((x?.version ?? 0) !== c.expected) throw new VersionConflictError();
            const now = natural(this.#clock.now());
            if (a.kind === 'create') {
              requireValid(!x);
              return this.#create(ctx, checkoutId, a.cartId, now, active);
            }
            requireValid(x);
            if (a.kind === 'cancel')
              return this.#compensator.stop(
                ctx,
                x,
                now >= x.deadline ? 'expired' : 'cancelled',
                active,
              );
            requireValid(now < x.deadline);
            if (a.kind === 'quote') {
              const priced = await this.#quoteStore.price(ctx, x, a.request, active);
              const result: Checkout = {
                ...x,
                state: 'quoted',
                version: x.version + 1,
                quoteDigest: priced.digest,
                cartVersion: priced.cartVersion,
              };
              return {
                result,
                change: {
                  ...mergeMutations(ctx, [
                    priced.change,
                    checkoutChange(ctx, x, result, x.deadline),
                  ]),
                  validUntil: Math.min(x.deadline, priced.validUntil),
                },
              };
            }
            return this.#accept(c, x, a, now, active);
          },
          (value) => {
            const result = checkoutAt(value, ctx, checkoutId, c.expected + 1);
            switch (a.kind) {
              case 'create':
                requireValid(result.state === 'draft' && result.cartId === a.cartId);
                break;
              case 'quote':
                requireValid(
                  result.state === 'quoted' &&
                    result.cartId === a.request.cartId &&
                    result.cartVersion === a.request.cartVersion &&
                    result.quoteDigest !== null,
                );
                break;
              case 'accept':
                requireValid(
                  result.state === 'processing' &&
                    result.quoteDigest === a.digest &&
                    result.cartVersion !== null &&
                    result.attemptId === expectedAttempt,
                );
                break;
              case 'cancel':
                requireValid(
                  result.state === 'cancelled' ||
                    result.state === 'expired' ||
                    (result.state === 'compensating' &&
                      (result.target === 'cancelled' || result.target === 'expired')),
                );
                break;
            }
            return result;
          },
          s,
        ),
      signal,
    );
  }
  async #create(
    ctx: Context,
    checkoutId: string,
    cartId: string,
    now: number,
    active: AbortSignal,
  ): Promise<Prepared<Checkout>> {
    const cartKey = key('cart', cartId),
      cart = await this.#store.load(ctx, cartKey, active);
    checkedVersion(cart, cartKey);
    requireValid(cart);
    const current = decodeCart(cart.value, this.#cart);
    requireValid(
      current.id === cartId &&
        current.tenant === ctx.tenant &&
        current.status === 'open' &&
        current.version === cart.version,
    );
    const deadline = Math.min(natural(now + this.#ttl), current.expiresAt);
    requireValid(now < deadline);
    const result: Checkout = {
      id: checkoutId,
      tenant: ctx.tenant,
      cartId: cartId,
      version: 1,
      state: 'draft',
      deadline,
      quoteDigest: null,
      cartVersion: null,
      attemptId: null,
      target: null,
    };
    return {
      result,
      change: {
        ...mergeMutations(ctx, [
          guard(ctx, 'cart', cartId, current.version),
          checkoutChange(ctx, null, result, deadline),
        ]),
        validUntil: deadline,
      },
    };
  }
  async #accept(
    c: Command,
    x: Checkout,
    a: Extract<CheckoutCommand, { kind: 'accept' }>,
    now: number,
    active: AbortSignal,
  ): Promise<Prepared<Checkout>> {
    const ctx = c.ctx,
      checkoutId = x.id;
    requireValid(x.state === 'quoted' && x.quoteDigest === a.digest && x.cartVersion !== null);
    const q = await this.#quote(ctx, x, active);
    const cart = prepareCart(
      ctx,
      x.cartId,
      x.cartVersion,
      await this.#store.load(ctx, key('cart', x.cartId), active),
      { kind: 'lock', checkoutId, quotedVersion: x.cartVersion },
      now,
      this.#cart,
    );
    const request = { id: x.id, checkoutId, lines: holdLines(q, a.allocations) };
    const hold = await this.#inventory.prepareReserve(
      { ...c, expected: 0 },
      { ...request, lines: request.lines.map((line) => ({ ...line })) },
      active,
    );
    const { result: held, change: expectedHold } = await verifyPreparedHold(
      this.#store,
      ctx,
      request,
      hold,
      natural(this.#clock.now()),
      active,
      request.lines.length,
      this.#cart.maxQuantity,
      this.#holdPolicy,
    );
    const deadline = Math.min(x.deadline, q.expiresAt, held.expiresAt, cart.result.expiresAt);
    requireValid(now < deadline && (q.totals.payable.minor === 0n) === (a.method === null));
    const parts = [
      cart.change,
      expectedHold,
      guard(ctx, 'order', x.id, 0),
      guard(ctx, 'checkout_order', x.id, 0),
    ];
    let attemptId: string | null = null;
    if (a.method) {
      const command = authorizationCommand(ctx);
      const authorization = {
        kind: 'authorize' as const,
        account: a.method.account,
        paymentId: x.id,
        method: a.method,
        amount: q.totals.payable,
        components: chargeComponents(q, this.#cart.maxLines),
      };
      const prepared = await this.#payments.prepareAuthorization(
        structuredClone(command),
        structuredClone(authorization),
        deadline,
        active,
      );
      const verifiedAt = natural(this.#clock.now());
      const payment = JSON.parse(
        encodeCanonicalJson(prepared, { items: authorization.components.length * 12 + 256 }),
      ) as typeof prepared;
      await verifyPreparedAuthorization(
        command,
        authorization,
        payment,
        deadline,
        active,
        authorization.components.length,
        this.#payments.retentionMs,
        verifiedAt,
      );
      parts.push(payment.change);
      attemptId = payment.result.attemptId;
    } else parts.push(guard(ctx, 'payment', x.id, 0));
    const result: Checkout = {
      ...x,
      version: x.version + 1,
      state: 'processing',
      deadline,
      attemptId,
    };
    parts.push({ ...checkoutChange(ctx, x, result, now), validUntil: deadline });
    return { result, change: mergeMutations(ctx, parts) };
  }
  async resume(input: Context, checkoutId: string, signal: AbortSignal): Promise<CheckoutResult> {
    const ctx = context(input),
      k = key('checkout', checkoutId);
    return this.#store.withinDeadline(async (s) => {
      const x = await this.load(ctx, checkoutId, s);
      requireValid(x);
      const now = natural(this.#clock.now());
      const save = (step: string, prepare: (s: AbortSignal) => Promise<Prepared<Checkout>>) =>
        runCommand(
          this.#store,
          { ctx, key: id(`resume_${step}_${x.version}`), expected: x.version },
          k,
          { step },
          prepare,
          (value) => {
            const result = checkoutAt(value, ctx, checkoutId, x.version + 1);
            requireValid(
              result.cartId === x.cartId &&
                result.quoteDigest === x.quoteDigest &&
                result.cartVersion === x.cartVersion &&
                result.attemptId === x.attemptId,
            );
            return result;
          },
          s,
          'checkout_resume',
        );
      const poll = (): Prepared<Checkout> => {
        const result = { ...x, version: natural(x.version + 1) };
        return {
          result,
          change: {
            ...writeEntity(ctx, k, x.version, result, 'checkout.poll_scheduled', {
              state: x.state,
            }),
            due: [
              {
                key: k,
                queue: CHECKOUT_RECOVERY_QUEUE,
                dueAt: Math.min(
                  x.state === 'compensating' ? Number.MAX_SAFE_INTEGER : x.deadline,
                  natural(this.#clock.now() + this.#poll),
                ),
              },
            ],
          },
        };
      };
      if (['completed', 'failed', 'cancelled', 'expired'].includes(x.state)) return x;
      if (x.state === 'compensating') {
        const finished = await this.#compensator.finish(ctx, x, s);
        if (!finished) return save('poll', async () => poll());
        return save('finish', async () => finished);
      }
      if (now >= x.deadline)
        return save('expire', (active) => this.#compensator.stop(ctx, x, 'expired', active));
      if (x.state === 'draft' || x.state === 'quoted') return x;
      const reply = x.attemptId ? await this.#payments.reconcile(ctx, x.attemptId, s) : null;
      if (this.#clock.now() >= x.deadline)
        return save('expire', (active) => this.#compensator.stop(ctx, x, 'expired', active));
      if (reply?.status === 'failed')
        return save('fail', (active) => this.#compensator.stop(ctx, x, 'failed', active));
      if (reply?.status === 'requires_action') {
        const repeat = x.state === 'awaiting_action';
        const waiting = await save(repeat ? 'poll' : 'challenge', async () => {
          const result: Checkout = {
            ...x,
            state: 'awaiting_action',
            version: natural(x.version + 1),
          };
          const change = repeat
            ? poll().change
            : checkoutChange(ctx, x, result, Math.min(x.deadline, now + this.#poll));
          return {
            result,
            change: mergeMutations(ctx, [
              { ...change, validUntil: x.deadline },
              guard(ctx, 'payment', x.id, reply.paymentVersion),
            ]),
          };
        });
        if (this.#clock.now() >= x.deadline) throw new CommerceError('expired');
        return { ...waiting, ...(reply.challengeRef ? { challengeRef: reply.challengeRef } : {}) };
      }
      if (reply?.status === 'pending') return save('poll', async () => poll());
      if (x.state === 'awaiting_action')
        return save('continue', async () => {
          const result: Checkout = { ...x, state: 'processing', version: x.version + 1 };
          return { result, change: checkoutChange(ctx, x, result, now) };
        });
      const payment = reply ? await this.#payments.load(ctx, x.id, s) : null;
      if (reply) {
        requireValid(payment);
        if (payment.state !== 'authorized')
          return save('fail', (active) => this.#compensator.stop(ctx, x, 'failed', active));
      }
      return save('place', async (active) => {
        const q = await this.#quote(ctx, x, active);
        const prepared = await this.#orders.preparePlacement(
          { ctx, key: id('place_order'), expected: 0 },
          x.id,
          { checkoutId: x.id, reservationId: x.id, quote: structuredClone(q) },
          active,
          payment?.version ?? 0,
        );
        const order = await verifyCheckoutPlacement(
          this.#store,
          ctx,
          x.id,
          q,
          payment,
          prepared,
          this.#clock,
          active,
        );
        const cart = await this.#store.load(ctx, key('cart', x.cartId), active);
        requireValid(cart && x.cartVersion !== null);
        const converted = prepareCart(
          ctx,
          x.cartId,
          x.cartVersion + 1,
          cart,
          { kind: 'convert', checkoutId: x.id },
          this.#clock.now(),
          this.#cart,
        );
        const result: Checkout = { ...x, state: 'completed', version: x.version + 1 };
        return {
          result,
          change: {
            ...mergeMutations(ctx, [
              order.change,
              converted.change,
              checkoutChange(ctx, x, result, null),
            ]),
            validUntil: Math.min(
              x.deadline,
              order.change.validUntil ?? x.deadline,
              converted.change.validUntil ?? x.deadline,
            ),
          },
        };
      });
    }, signal);
  }
  /**
   * Resumes one page of due checkouts. Failures are reported per checkout and rescheduled with
   * backoff; a checkout that keeps failing is parked for merchant reconciliation.
   */
  recover(
    input: Context,
    after: string | null,
    limit: number,
    signal: AbortSignal,
  ): Promise<CheckoutRecoveryPage> {
    return this.#recovery.recover(input, after, limit, signal);
  }
  /** Returns the recovery failure record for the checkout's current revision, if any. */
  recoveryStatus(
    input: Context,
    checkoutId: string,
    signal: AbortSignal,
  ): Promise<CheckoutRecoveryStatus | null> {
    return this.#recovery.status(input, checkoutId, signal);
  }
  close(signal?: AbortSignal): Promise<void> {
    return this.#store.close(signal);
  }
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}
