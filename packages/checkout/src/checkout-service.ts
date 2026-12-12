import { type CartLimits, decodeCart, prepareCart } from '@commerce-primitives/cart';
import {
  type Command,
  type CommerceStore,
  checkedCommand,
  checkedVersion,
  commandDigest,
  type Json,
  type Mutation,
  mergeMutations,
  type Page,
  type Prepared,
  runCommand,
  TimedStore,
  VersionConflictError,
  writeEntity,
} from '@commerce-primitives/events';
import { type InventoryService, verifyReservationHold } from '@commerce-primitives/inventory';
import { archiveQuote, type OrderService } from '@commerce-primitives/order';
import {
  type PaymentService,
  paymentAttemptId,
  paymentReversed,
  verifyPreparedAuthorization,
} from '@commerce-primitives/payment';
import {
  normalizeQuoteRequest,
  type Quote,
  type QuoteEngine,
  type QuoteRequest,
  quoteDigest,
  quoteRequestDigest,
} from '@commerce-primitives/pricing';
import {
  boundedList,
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
} from '@commerce-primitives/util';
import {
  acceptInput,
  type Checkout,
  type CheckoutCommand,
  type CheckoutResult,
  chargeComponents,
  checkoutState,
  decideCheckout,
  guard,
  holdLines,
} from './checkout.ts';

function decodeQuotePayload(wire: string): Omit<Quote, 'digest'> {
  return JSON.parse(wire, (name, v: unknown) => {
    if (name !== 'minor') return v;
    requireValid(typeof v === 'string' && /^(0|[1-9][0-9]{0,23})$/.test(v));
    return BigInt(v);
  }) as Omit<Quote, 'digest'>;
}
export interface CheckoutOptions {
  readonly store: CommerceStore;
  readonly quotes: Pick<QuoteEngine, 'quote'>;
  readonly payments: PaymentService;
  readonly inventory: InventoryService;
  readonly orders: OrderService;
  readonly clock: Clock;
  readonly cartLimits?: CartLimits;
  readonly maxRules?: number;
  readonly maxSlices?: number;
  readonly snapshotBytes?: number;
  readonly ttlMs?: number;
  readonly pollMs?: number;
  readonly maxPage?: number;
  readonly concurrency?: number;
  readonly timeoutMs?: number;
  readonly storeTimeoutMs?: number;
}
const key = (kind: string, id: string) => ({ kind, id: identifier(id) });
const encode = (value: unknown): string =>
  JSON.stringify(value, (_, v: unknown) => (typeof v === 'bigint' ? String(v) : v));
function authorizationCommand(ctx: Context): Command {
  return { ctx, expected: 0, key: id('checkout_authorize') };
}
function checkoutAt(value: unknown, ctx: Context, checkoutId: string, version: number): Checkout {
  const result = checkoutState(value);
  requireValid(
    result.id === checkoutId && result.tenant === ctx.tenant && result.version === version,
  );
  return result;
}
export class CheckoutService {
  #store: TimedStore;
  #quotes: Pick<QuoteEngine, 'quote'>;
  #inventory: InventoryService;
  #payments: PaymentService;
  #orders: OrderService;
  #clock: Clock;
  #cart: CartLimits;
  #rules: number;
  #slices: number;
  #bytes: number;
  #ttl: number;
  #poll: number;
  #page: number;
  constructor(o: CheckoutOptions) {
    if (
      typeof o.quotes?.quote !== 'function' ||
      typeof o.payments?.prepareAuthorization !== 'function' ||
      typeof o.payments.reverse !== 'function' ||
      typeof o.inventory?.prepareReserve !== 'function' ||
      typeof o.orders?.preparePlacement !== 'function' ||
      typeof o.clock?.now !== 'function'
    )
      throw new TypeError('Invalid checkout dependency');
    this.#quotes = o.quotes;
    this.#inventory = o.inventory;
    this.#payments = o.payments;
    this.#orders = o.orders;
    this.#clock = o.clock;
    this.#cart = {
      maxLines: integer(o.cartLimits?.maxLines ?? 100),
      maxQuantity: integer(o.cartLimits?.maxQuantity ?? 9999),
    };
    this.#rules = integer(o.maxRules ?? 32);
    this.#slices = integer(o.maxSlices ?? 100);
    this.#bytes = integer(o.snapshotBytes ?? 131072);
    this.#ttl = integer(o.ttlMs ?? 900000);
    this.#poll = integer(o.pollMs ?? 30000);
    this.#page = integer(o.maxPage ?? 200);
    this.#store = new TimedStore(o.store, o.clock, o.storeTimeoutMs, o.concurrency, o.timeoutMs);
  }
  async load(input: Context, checkoutId: string, s: AbortSignal): Promise<Checkout | null> {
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
  async #quote(ctx: Context, x: Checkout, s: AbortSignal): Promise<Quote> {
    const k = key('checkout_quote', x.id),
      row = await this.#store.load(ctx, k, s);
    checkedVersion(row, k);
    requireValid(
      row &&
        typeof row.value.wire === 'string' &&
        row.value.wire.length <= this.#bytes &&
        x.quoteDigest,
    );
    const wire = row.value.wire;
    if ((await quoteDigest(wire, s, this.#bytes)) !== x.quoteDigest) {
      const current = await this.load(ctx, x.id, s);
      if (current && current.version > x.version && current.quoteDigest !== x.quoteDigest)
        throw new VersionConflictError();
      requireValid(false);
    }
    const payload = decodeQuotePayload(wire);
    requireValid(
      payload.tenant === ctx.tenant &&
        payload.cartId === x.cartId &&
        payload.cartVersion === x.cartVersion,
    );
    return { ...payload, digest: x.quoteDigest };
  }
  async quoted(
    input: Context,
    checkoutId: string,
    signal: AbortSignal,
    expectedDigest?: string,
  ): Promise<Quote> {
    checkAbort(signal);
    if (expectedDigest !== undefined)
      requireValid(typeof expectedDigest === 'string' && /^[a-f0-9]{64}$/.test(expectedDigest));
    const ctx = context(input);
    return this.#store.withinDeadline(async (s) => {
      const x = await this.load(ctx, checkoutId, s);
      requireValid(x);
      if (expectedDigest !== undefined && expectedDigest !== x.quoteDigest)
        throw new VersionConflictError();
      return this.#quote(ctx, x, s);
    }, signal);
  }
  #change(ctx: Context, before: Checkout | null, next: Checkout, dueAt: number | null): Mutation {
    if (before) decideCheckout(before.state, next.state);
    const k = key('checkout', next.id);
    return {
      ...writeEntity(ctx, k, before?.version ?? 0, next, `checkout.${next.state}`, {
        cartId: next.cartId,
        state: next.state,
        target: next.target,
        quoteDigest: next.quoteDigest,
      }),
      due: [{ queue: 'checkout_recovery', key: k, dueAt }],
    };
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
    switch (action.kind) {
      case 'quote': {
        fields(action, ['kind', 'request']);
        const request = normalizeQuoteRequest(
          action.request,
          this.#cart.maxLines!,
          this.#rules,
          this.#cart.maxQuantity!,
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
              return this.#stop(ctx, x, now >= x.deadline ? 'expired' : 'cancelled', active);
            requireValid(now < x.deadline);
            if (a.kind === 'quote') return this.#price(ctx, x, a.request, active);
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
          this.#change(ctx, null, result, deadline),
        ]),
        validUntil: deadline,
      },
    };
  }
  async #price(
    ctx: Context,
    x: Checkout,
    request: QuoteRequest,
    active: AbortSignal,
  ): Promise<Prepared<Checkout>> {
    requireValid((x.state === 'draft' || x.state === 'quoted') && request.cartId === x.cartId);
    const cartKey = key('cart', x.cartId),
      row = await this.#store.load(ctx, cartKey, active);
    checkedVersion(row, cartKey, request.cartVersion);
    requireValid(row);
    const cart = decodeCart(row.value, this.#cart);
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
      active,
      this.#cart.maxLines,
      this.#rules,
      this.#cart.maxQuantity,
    );
    const { digest, ...payload } = await this.#quotes.quote(structuredClone(request), active);
    const wire = encode(payload);
    requireValid((await quoteDigest(wire, active, this.#bytes)) === digest);
    const q = { ...decodeQuotePayload(wire), digest };
    archiveQuote(q, this.#cart.maxLines);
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
        (q.service?.id ?? null) === request.service &&
        q.lines.length === cart.lines.length,
    );
    for (const line of q.lines) {
      const item = indexed.get(line.id);
      requireValid(item && item.variantId === line.variantId && item.quantity === line.quantity);
    }
    const qk = key('checkout_quote', x.id),
      old = await this.#store.load(ctx, qk, active);
    checkedVersion(old, qk);
    const result: Checkout = {
      ...x,
      state: 'quoted',
      version: x.version + 1,
      quoteDigest: digest,
      cartVersion: cart.version,
    };
    return {
      result,
      change: {
        ...mergeMutations(ctx, [
          guard(ctx, 'cart', x.cartId, cart.version),
          writeEntity(ctx, qk, old?.version ?? 0, { wire }, 'checkout.quote_saved', {
            digest,
          }),
          this.#change(ctx, x, result, x.deadline),
        ]),
        validUntil: Math.min(x.deadline, q.expiresAt),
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
    const verifyHold = (value: unknown) =>
      verifyReservationHold(
        ctx.tenant,
        request,
        value,
        request.lines.length,
        this.#cart.maxQuantity,
      );
    const held = verifyHold(hold.result);
    const write = hold.change.writes.find(
      (w) => w.key.kind === 'reservation' && w.key.id === checkoutId,
    );
    requireValid(
      write && write.schemaVersion === 1 && verifyHold(write.value).expiresAt === held.expiresAt,
    );
    const deadline = Math.min(x.deadline, q.expiresAt, held.expiresAt, cart.result.expiresAt);
    requireValid(now < deadline && (q.totals.payable.minor === 0n) === (a.method === null));
    const parts = [
      cart.change,
      hold.change,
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
        components: chargeComponents(q),
      };
      const payment = structuredClone(
        await this.#payments.prepareAuthorization(
          structuredClone(command),
          structuredClone(authorization),
          deadline,
          active,
        ),
      );
      await verifyPreparedAuthorization(
        command,
        authorization,
        payment,
        deadline,
        active,
        authorization.components.length,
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
    parts.push({ ...this.#change(ctx, x, result, now), validUntil: deadline });
    return { result, change: mergeMutations(ctx, parts) };
  }
  async #stop(
    ctx: Context,
    x: Checkout,
    target: 'failed' | 'expired' | 'cancelled',
    s: AbortSignal,
  ): Promise<Prepared<Checkout>> {
    const parts: Mutation[] = [];
    const pending = x.state === 'processing' || x.state === 'awaiting_action';
    requireValid(pending || x.state === 'draft' || x.state === 'quoted');
    if (pending) {
      const r = await this.#inventory.load(ctx, x.id, s);
      requireValid(r && r.checkoutId === x.id && !r.orderId);
      if (r.state === 'held')
        parts.push(
          (
            await this.#inventory.prepareSettlement(
              { ctx, expected: r.version, key: id('release') },
              { kind: 'release', id: x.id, checkoutId: x.id },
              s,
              r,
            )
          ).change,
        );
      else requireValid(r.state === 'expired' || r.state === 'released');
      const cart = await this.#store.load(ctx, key('cart', x.cartId), s);
      requireValid(cart);
      parts.push(
        prepareCart(
          ctx,
          x.cartId,
          cart.version,
          cart,
          { kind: 'unlock', checkoutId: x.id },
          this.#clock.now(),
          this.#cart,
        ).change,
      );
      if (x.attemptId) {
        const stop = await this.#payments.prepareStopAuthorization(ctx, x.attemptId, s);
        if (stop) parts.push(stop);
      }
    }
    const result: Checkout = {
      ...x,
      state: pending ? 'compensating' : target,
      target: pending ? target : null,
      version: x.version + 1,
    };
    parts.push(this.#change(ctx, x, result, pending ? this.#clock.now() : null));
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
                queue: 'checkout_recovery',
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
        const p = x.attemptId ? await this.#payments.reverse(ctx, x.id, s) : null;
        if (p && !paymentReversed(p)) return save('poll', async () => poll());
        requireValid(x.target);
        const result: Checkout = { ...x, state: x.target, target: null, version: x.version + 1 };
        return save('finish', async () => ({
          result,
          change: mergeMutations(ctx, [
            this.#change(ctx, x, result, null),
            guard(ctx, 'payment', x.id, p?.version ?? 0),
          ]),
        }));
      }
      if (now >= x.deadline)
        return save('expire', (active) => this.#stop(ctx, x, 'expired', active));
      if (x.state === 'draft' || x.state === 'quoted') return x;
      const reply = x.attemptId ? await this.#payments.reconcile(ctx, x.attemptId, s) : null;
      if (this.#clock.now() >= x.deadline)
        return save('expire', (active) => this.#stop(ctx, x, 'expired', active));
      if (reply?.status === 'failed')
        return save('fail', (active) => this.#stop(ctx, x, 'failed', active));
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
            : this.#change(ctx, x, result, Math.min(x.deadline, now + this.#poll));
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
          return { result, change: this.#change(ctx, x, result, now) };
        });
      const payment = reply ? await this.#payments.load(ctx, x.id, s) : null;
      if (reply) {
        requireValid(payment);
        if (payment.state !== 'authorized')
          return save('fail', (active) => this.#stop(ctx, x, 'failed', active));
      }
      return save('place', async (active) => {
        const q = await this.#quote(ctx, x, active);
        const order = await this.#orders.preparePlacement(
          { ctx, key: id('place_order'), expected: 0 },
          x.id,
          { checkoutId: x.id, reservationId: x.id, quote: q },
          active,
          payment?.version ?? 0,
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
              this.#change(ctx, x, result, null),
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
  async recover(
    input: Context,
    after: string | null,
    limit: number,
    signal: AbortSignal,
  ): Promise<Page<string>> {
    const ctx = context(input);
    return this.#store.withinDeadline(async (s) => {
      const page = await this.#store.due(
        ctx,
        { queue: 'checkout_recovery', after, limit: integer(limit, 1, this.#page) },
        s,
      );
      const items: string[] = [];
      for (const k of boundedList(page.items, limit)) {
        requireValid(k.kind === 'checkout');
        try {
          await this.resume(ctx, k.id, s);
          items.push(k.id);
        } catch (error) {
          if (!(error instanceof VersionConflictError)) throw error;
        }
      }
      return { items, next: page.next };
    }, signal);
  }
  close(signal?: AbortSignal): Promise<void> {
    return this.#store.close(signal);
  }
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}
