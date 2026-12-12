import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CartService } from '@commerceworker/cart';
import { type CheckoutCommand, CheckoutService } from '@commerceworker/checkout';
import type { ChangeSet, CommerceStore, JsonObject } from '@commerceworker/events';
import { MemoryCommerceStore } from '@commerceworker/events/testing';
import { OrderService } from '@commerceworker/order';
import { type AttemptLookup, type PaymentProvider, PaymentService } from '@commerceworker/payment';
import { MemoryPaymentProcessor } from '@commerceworker/payment/testing';
import { type QuoteRequest, quoteDigest } from '@commerceworker/pricing';
import { id } from '@commerceworker/util';
import { basket } from '../../quotes/basket.ts';
import { acceptPurchase, checkoutServices, purchase } from '../purchase.ts';

const s = new AbortController().signal;
async function fixture(
  mode: 'approve' | 'decline' | 'challenge' = 'approve',
  digital = false,
  count = 1,
) {
  const { options, request } = basket(1),
    { clock } = options,
    { ctx } = request,
    db = new MemoryCommerceStore(clock),
    processor = new MemoryPaymentProcessor(clock, { authorization: mode });
  let offline = false,
    commit = 0,
    fail = 0,
    after = false,
    lose = false,
    submits = 0;
  let nextCommit: ((change: ChangeSet) => void) | undefined;
  const live = () => {
    if (offline) throw Error('offline');
  };
  const store: CommerceStore = {
    load: (...a) => {
      live();
      return db.load(...a);
    },
    receipt: (...a) => {
      live();
      return db.receipt(...a);
    },
    due: (...a) => {
      live();
      return db.due(...a);
    },
    commit: async (...a) => {
      live();
      const stop = ++commit === fail;
      if (stop && !after) {
        offline = true;
        live();
      }
      const observe = nextCommit;
      nextCommit = undefined;
      observe?.(a[1]);
      const r = await db.commit(...a);
      if (stop) {
        offline = true;
        live();
      }
      return r;
    },
  };
  const provider: PaymentProvider = {
    retentionMs: processor.retentionMs,
    lookup: (i, s) => processor.lookup(i, s),
    submit: async (i, s) => {
      submits++;
      const r = await processor.submit(i, s);
      if (lose) {
        lose = false;
        throw Error('lost SECRET');
      }
      return r;
    },
  };
  const restart = (adapter: PaymentProvider = provider) =>
    checkoutServices(options, store, adapter, 100);
  const services = restart(),
    { cart, inventory } = services,
    c = (key: string, expected: number) => ({ ctx, expected, key: id<'command'>(key) });
  await cart.apply(c('cart', 0), 'cart', { kind: 'create', currency: 'USD' }, s);
  const current = await cart.apply(
    c('add', 1),
    'cart',
    {
      kind: 'edit',
      edits: Array.from({ length: count }, () => ({
        kind: 'add' as const,
        quantity: 1,
        variantId: digital ? 'download' : 'book',
      })),
    },
    s,
  );
  if (!digital) await inventory.adjust(c('seed', 0), { location: 'west', sku: 'SKU' }, count, s);
  const req: QuoteRequest = {
    ...request,
    lines: current.lines,
    cartVersion: current.version,
    ...(digital
      ? {
          service: null,
          rules: [
            {
              id: 'free',
              priority: 0,
              kind: 'percentage' as const,
              bps: 10000,
              rounding: 'halfEven' as const,
              startsAt: 0,
              endsAt: 900,
            },
          ],
        }
      : {}),
  };
  const accept = (digest: string): CheckoutCommand => ({
    kind: 'accept',
    digest,
    allocations: digital
      ? []
      : current.lines.map((line) => ({ lineId: line.id, location: 'west', quantity: 1 })),
    method: digital ? null : { account: 'merchant', tenant: ctx.tenant, vaultId: 'vm_PRIVATE' },
  });
  async function start(api = services.checkout) {
    await api.execute(c('create', 0), 'purchase', { kind: 'create', cartId: 'cart' }, s);
    const x = await api.execute(c('quote', 1), 'purchase', { kind: 'quote', request: req }, s);
    return api.execute(c('accept', 2), 'purchase', accept(x.quoteDigest!), s);
  }
  return {
    ...services,
    db,
    clock,
    ctx,
    c,
    req,
    processor,
    start,
    accept,
    restart,
    lose: () => {
      lose = true;
    },
    beforeNextCommit: (observe: (change: ChangeSet) => void) => {
      nextCommit = observe;
    },
    calls: () => submits,
    commits: () => commit,
    crash: (n: number, post: boolean) => {
      commit = 0;
      fail = n;
      after = post;
    },
    restore: () => {
      offline = false;
      fail = 0;
    },
    isOffline: () => offline,
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
function dependencies(f: Fixture) {
  const { quotes, payments, inventory, orders, clock } = f;
  return { store: f.db, quotes, payments, inventory, orders, clock };
}
test('packed checkout example and zero-value digital order', async () => {
  const { options, request } = basket(1);
  await purchase(options, request, s);
  const f = await fixture('approve', true);
  await f.start();
  const x = await f.checkout.resume(f.ctx, 'purchase', s);
  assert.equal(x.state, 'completed');
  assert.equal(f.calls(), 0);
  assert.equal((await f.orders.history(f.ctx, 'purchase', s))?.totals.payable, '0');
});
test('checkout refuses a prepared placement that omits the quote archive', async () => {
  const f = await fixture('approve', true);
  await f.start();
  const prepare = f.orders.preparePlacement.bind(f.orders);
  f.orders.preparePlacement = async (...args) => {
    const { result, change } = await prepare(...args);
    return {
      result,
      change: { ...change, writes: change.writes.filter((w) => w.key.kind !== 'order_quote') },
    };
  };
  await assert.rejects(f.checkout.resume(f.ctx, 'purchase', s), { code: 'invalid' });
  assert.equal((await f.cart.load(f.ctx, 'cart', s))?.status, 'locked');
  assert.equal(await f.db.load(f.ctx, { kind: 'order', id: 'purchase' }, s), null);
  f.orders.preparePlacement = prepare;
  assert.equal((await f.checkout.resume(f.ctx, 'purchase', s)).state, 'completed');
});
type CrashMode = 'paid' | 'challenge' | 'free-digital' | 'expiry-compensation';
const terminal = new Set(['completed', 'failed', 'expired', 'cancelled']);
/** Drives one purchase to its terminal state. Replays on fresh services after any crash. */
function crashDriver(f: Fixture, mode: CrashMode) {
  let confirmed = false,
    authorized = false;
  return async (api: CheckoutService) => {
    const x = await f.start(api);
    if (mode === 'expiry-compensation') {
      if (!authorized) {
        assert.ok(x.attemptId);
        assert.equal((await f.payments.reconcile(f.ctx, x.attemptId, s)).status, 'succeeded');
        authorized = true;
      }
      if (f.clock.now() < x.deadline) f.clock.advance(x.deadline - f.clock.now());
    }
    for (let step = 0; step < 6; step++) {
      const r = await api.resume(f.ctx, 'purchase', s);
      if (terminal.has(r.state)) return r;
      if (r.state === 'awaiting_action' && !confirmed) {
        const q = await api.quoted(f.ctx, 'purchase', null, s);
        await f.processor.confirm(
          {
            tenant: f.ctx.tenant,
            account: 'merchant',
            paymentId: 'purchase',
            attemptId: x.attemptId!,
            kind: 'authorize',
            parent: null,
            amount: { currency: q.currency, minor: String(q.totals.payable.minor) },
          },
          true,
          s,
        );
        confirmed = true;
      }
    }
    throw Error('checkout did not settle');
  };
}
async function crashFixture(mode: CrashMode) {
  return fixture(mode === 'challenge' ? 'challenge' : 'approve', mode === 'free-digital');
}
for (const mode of ['paid', 'challenge', 'free-digital', 'expiry-compensation'] as const)
  test(`crash before and after each ${mode} checkout commit, then replay on fresh services`, async () => {
    const clean = await crashFixture(mode);
    clean.crash(0, false);
    await crashDriver(clean, mode)(clean.checkout);
    const boundaries = clean.commits();
    assert.ok(boundaries >= 4);
    for (const after of [false, true])
      for (let boundary = 1; boundary <= boundaries; boundary++) {
        const f = await crashFixture(mode);
        const drive = crashDriver(f, mode);
        f.crash(boundary, after);
        await assert.rejects(drive(f.checkout));
        assert.equal(f.isOffline(), true, `${mode} boundary ${boundary}`);
        f.restore();
        const { checkout } = f.restart();
        const final = await drive(checkout);
        const events = (await f.db.read(f.ctx, null, 200, s)).items;
        const count = (type: string) => events.filter((e) => e.type === type).length;
        const payment = await f.payments.load(f.ctx, 'purchase', s);
        if (mode === 'expiry-compensation') {
          assert.equal(final.state, 'expired');
          assert.equal(payment?.state, 'voided');
          assert.equal((await f.cart.load(f.ctx, 'cart', s))?.status, 'open');
          assert.equal(await f.orders.load(f.ctx, 'purchase', s), null);
          const level = await f.inventory.level(f.ctx, { sku: 'SKU', location: 'west' }, s);
          assert.equal(level?.held, 0);
          assert.equal(level?.allocated, 0);
          assert.equal(count('checkout.expired'), 1);
        } else {
          assert.equal(final.state, 'completed');
          assert.equal((await f.cart.load(f.ctx, 'cart', s))?.status, 'converted');
          assert.equal(count('order.placed'), 1);
          assert.equal(count('checkout.completed'), 1);
          if (mode === 'free-digital') {
            assert.equal(payment, null);
            assert.equal(f.calls(), 0);
          } else {
            assert.equal(payment?.state, 'authorized');
            assert.equal(
              (await f.inventory.level(f.ctx, { sku: 'SKU', location: 'west' }, s))?.allocated,
              1,
            );
            assert.equal(count('processor.claimed'), 1);
            assert.equal(f.calls(), 1);
          }
        }
        assert.deepEqual((await f.db.due(f.ctx, { queue: 'checkout_recovery' }, s)).items, []);
        assert.ok(
          await f.db.receipt(
            f.ctx,
            {
              namespace: 'checkout',
              target: { kind: 'checkout', id: 'purchase' },
              key: id('accept'),
            },
            s,
          ),
        );
        assert.doesNotMatch(JSON.stringify(events), /vm_PRIVATE|SECRET|action_/);
      }
  });
test('challenge survives restart and returns its private continuation only to the caller', async () => {
  const f = await fixture('challenge');
  const x = await f.start(),
    waiting = await f.checkout.resume(f.ctx, 'purchase', s);
  assert.equal(waiting.state, 'awaiting_action');
  assert.ok(waiting.challengeRef);
  const q = await f.checkout.quoted(f.ctx, 'purchase', null, s);
  const lookup: AttemptLookup = {
    tenant: f.ctx.tenant,
    account: 'merchant',
    paymentId: 'purchase',
    attemptId: x.attemptId!,
    kind: 'authorize',
    parent: null,
    amount: { currency: 'USD', minor: String(q.totals.payable.minor) },
  };
  await f.processor.confirm(lookup, true, s);
  const restarted = f.restart();
  assert.equal((await restarted.checkout.resume(f.ctx, 'purchase', s)).state, 'processing');
  assert.equal((await restarted.checkout.resume(f.ctx, 'purchase', s)).state, 'completed');
  assert.doesNotMatch(JSON.stringify(await f.db.read(f.ctx, null, 100, s)), /action_|vm_PRIVATE/);
});
test('checkout returns a delayed challenge after a payment worker records uncertainty', async () => {
  const f = await fixture('challenge');
  const accepted = await f.start();
  const challenge = Promise.withResolvers<string>();
  const release = Promise.withResolvers<void>();
  let submissions = 0;
  const worker = f.restart({
    retentionMs: f.processor.retentionMs,
    lookup: (input, signal) =>
      submissions
        ? Promise.resolve({ ...input, status: 'unknown' })
        : f.processor.lookup(input, signal),
    submit: async (input, signal) => {
      submissions++;
      const reply = await f.processor.submit(input, signal);
      assert.ok(reply.challengeRef);
      challenge.resolve(reply.challengeRef);
      await release.promise;
      return reply;
    },
  });
  const resume = worker.checkout.resume(f.ctx, 'purchase', s);
  const ref = await challenge.promise;
  try {
    const concurrent = await worker.payments.reconcile(f.ctx, accepted.attemptId!, s);
    assert.equal(concurrent.status, 'pending');
  } finally {
    release.resolve();
  }
  const waiting = await resume;
  assert.equal(waiting.state, 'awaiting_action');
  assert.equal(waiting.challengeRef, ref);
  assert.equal(submissions, 1);
  const persisted = [
    await f.db.load(f.ctx, { kind: 'checkout', id: 'purchase' }, s),
    await f.db.load(f.ctx, { kind: 'payment_attempt', id: accepted.attemptId! }, s),
    await f.db.read(f.ctx, null, 100, s),
  ];
  assert.equal(JSON.stringify(persisted).includes(ref), false);
});
for (const alreadyWaiting of [false, true]) {
  test(`approval committed during checkout challenge ${alreadyWaiting ? 'poll' : 'transition'} suppresses the stale challenge`, async () => {
    const f = await fixture('challenge');
    const accepted = await f.start();
    if (alreadyWaiting) await f.checkout.resume(f.ctx, 'purchase', s);
    const before = await f.checkout.load(f.ctx, 'purchase', s);
    const q = await f.checkout.quoted(f.ctx, 'purchase', null, s);
    const lookup: AttemptLookup = {
      tenant: f.ctx.tenant,
      account: 'merchant',
      paymentId: 'purchase',
      attemptId: accepted.attemptId!,
      kind: 'authorize',
      parent: null,
      amount: { currency: q.currency, minor: String(q.totals.payable.minor) },
    };
    const commit = f.db.commit.bind(f.db);
    f.db.commit = async (...args) => {
      if (args[1].operation.namespace === 'checkout_resume') {
        f.db.commit = commit;
        await f.processor.confirm(lookup, true, s);
        assert.equal((await f.payments.reconcile(f.ctx, lookup.attemptId, s)).status, 'succeeded');
      }
      return commit(...args);
    };
    await assert.rejects(f.checkout.resume(f.ctx, 'purchase', s), { code: 'conflict' });
    assert.deepEqual(await f.checkout.load(f.ctx, 'purchase', s), before);
    if (alreadyWaiting)
      assert.equal((await f.checkout.resume(f.ctx, 'purchase', s)).state, 'processing');
    assert.equal((await f.checkout.resume(f.ctx, 'purchase', s)).state, 'completed');
    assert.equal(f.calls(), 1);
  });
}
test('a challenge that reaches the checkout deadline during commit is discarded', async () => {
  const f = await fixture('challenge');
  const accepted = await f.start();
  const commit = f.db.commit.bind(f.db);
  f.db.commit = async (...args) => {
    if (args[1].operation.namespace === 'checkout_resume') {
      f.db.commit = commit;
      f.clock.advance(accepted.deadline - f.clock.now());
    }
    return commit(...args);
  };
  await assert.rejects(f.checkout.resume(f.ctx, 'purchase', s), { code: 'expired' });
  assert.equal((await f.checkout.load(f.ctx, 'purchase', s))?.state, 'processing');
  assert.equal((await f.checkout.resume(f.ctx, 'purchase', s)).state, 'compensating');
  assert.equal(f.calls(), 1);
});
test('expiry after lost approval voids funds before terminal compensation', async () => {
  const f = await fixture();
  await f.start();
  f.lose();
  assert.equal((await f.checkout.resume(f.ctx, 'purchase', s)).state, 'processing');
  f.clock.advance(100);
  await f.inventory.expireOne(f.ctx, 'purchase', s);
  const { checkout } = f.restart();
  assert.equal((await checkout.resume(f.ctx, 'purchase', s)).state, 'compensating');
  assert.equal((await checkout.resume(f.ctx, 'purchase', s)).state, 'compensating');
  assert.equal((await checkout.resume(f.ctx, 'purchase', s)).state, 'expired');
  assert.equal((await f.payments.load(f.ctx, 'purchase', s))?.state, 'voided');
  assert.equal(f.calls(), 2);
  assert.equal((await f.cart.load(f.ctx, 'cart', s))?.status, 'open');
  assert.equal((await f.inventory.level(f.ctx, { sku: 'SKU', location: 'west' }, s))?.held, 0);
  assert.equal(await f.orders.load(f.ctx, 'purchase', s), null);
  assert.deepEqual((await f.db.due(f.ctx, { queue: 'checkout_recovery' }, s)).items, []);
});
test('recovery at the cart deadline expires the cart and voids its existing authorization', async () => {
  const { options, request } = basket(1);
  const { clock } = options;
  const { ctx } = request;
  await using store = new MemoryCommerceStore(clock);
  await using processor = new MemoryPaymentProcessor(clock);
  await using cart = new CartService(store, { clock, ttlMs: 25 });
  const services = checkoutServices(options, store, processor, 100);
  try {
    await acceptPurchase({ ...services, cart }, request, s);
    const locked = await cart.load(ctx, request.cartId, s);
    const checkout = await services.checkout.load(ctx, 'purchase', s);
    const hold = await services.inventory.load(ctx, 'purchase', s);
    assert.ok(locked && checkout?.attemptId && hold);
    assert.equal(locked.status, 'locked');
    assert.equal(checkout.deadline, locked.expiresAt);
    assert.ok(hold.expiresAt > checkout.deadline);
    clock.advance(checkout.deadline - clock.now() - 1);
    assert.equal(
      (await services.payments.reconcile(ctx, checkout.attemptId, s)).status,
      'succeeded',
    );
    clock.advance(1);
    const recover = () => services.checkout.resume(ctx, 'purchase', s);
    assert.equal((await recover()).state, 'compensating');
    assert.equal((await cart.load(ctx, request.cartId, s))?.status, 'expired');
    assert.equal((await services.inventory.load(ctx, 'purchase', s))?.state, 'released');
    assert.equal((await recover()).state, 'expired');
    assert.equal((await services.payments.load(ctx, 'purchase', s))?.state, 'voided');
    assert.equal(await services.orders.load(ctx, 'purchase', s), null);
    const events = await store.read(ctx, null, 100, s);
    assert.equal((await recover()).state, 'expired');
    assert.deepEqual(await store.read(ctx, null, 100, s), events);
  } finally {
    await Promise.all(Object.values(services).map((service) => service.close()));
    await Promise.all([
      options.catalog.close(),
      options.prices.close(),
      options.tax.close(),
      options.shipping.close(),
    ]);
  }
});
test('placement that reaches storage at the deadline leaves no partial order or receipt', async () => {
  const f = await fixture();
  const accepted = await f.start();
  assert.ok(accepted.attemptId);
  await f.payments.reconcile(f.ctx, accepted.attemptId, s);
  f.clock.advance(accepted.deadline - f.clock.now() - 1);
  const audit = await f.db.read(f.ctx, null, 100, s);
  const placements: ChangeSet[] = [];
  f.beforeNextCommit((change) => {
    assert.ok(change.facts.some((fact) => fact.type === 'order.placed'));
    assert.equal(change.validUntil, accepted.deadline);
    placements.push(change);
    f.clock.advance(1);
  });
  await assert.rejects(f.checkout.resume(f.ctx, 'purchase', s), { code: 'expired' });
  assert.equal(placements.length, 1);
  assert.equal(await f.db.receipt(f.ctx, placements[0]!.operation, s), null);
  assert.deepEqual(await f.db.read(f.ctx, null, 100, s), audit);
  assert.equal(await f.orders.load(f.ctx, 'purchase', s), null);
  assert.equal((await f.checkout.load(f.ctx, 'purchase', s))?.state, 'processing');
  assert.equal((await f.cart.load(f.ctx, 'cart', s))?.status, 'locked');
  assert.equal((await f.inventory.load(f.ctx, 'purchase', s))?.state, 'held');
  const { checkout } = f.restart();
  assert.equal((await checkout.resume(f.ctx, 'purchase', s)).state, 'compensating');
  assert.equal((await checkout.resume(f.ctx, 'purchase', s)).state, 'expired');
  assert.equal((await f.payments.load(f.ctx, 'purchase', s))?.state, 'voided');
  assert.equal((await f.cart.load(f.ctx, 'cart', s))?.status, 'open');
  assert.equal((await f.inventory.level(f.ctx, { sku: 'SKU', location: 'west' }, s))?.held, 0);
  assert.equal(await f.orders.load(f.ctx, 'purchase', s), null);
});
test('unexpected capture is refunded and rejection releases the cart', async () => {
  const f = await fixture();
  const x = await f.start();
  await f.payments.reconcile(f.ctx, x.attemptId!, s);
  await f.payments.execute(f.c('capture', 2), { kind: 'capture', paymentId: 'purchase' }, s);
  assert.equal((await f.checkout.resume(f.ctx, 'purchase', s)).state, 'compensating');
  assert.equal((await f.checkout.resume(f.ctx, 'purchase', s)).state, 'failed');
  assert.ok(
    (await f.payments.load(f.ctx, 'purchase', s))?.components.every((c) => c.returned === c.units),
  );
  assert.equal(f.calls(), 3);
  const d = await fixture('decline');
  await d.start();
  assert.equal((await d.checkout.resume(d.ctx, 'purchase', s)).state, 'compensating');
  assert.equal((await d.checkout.resume(d.ctx, 'purchase', s)).state, 'failed');
});
test('cancelling before first submission fences recovery and resolves definitive absence at expiry', async () => {
  const f = await fixture();
  await f.start();
  await f.checkout.execute(f.c('cancel', 3), 'purchase', { kind: 'cancel' }, s);
  assert.equal((await f.checkout.resume(f.ctx, 'purchase', s)).state, 'compensating');
  f.clock.advance(100);
  assert.equal((await f.checkout.resume(f.ctx, 'purchase', s)).state, 'cancelled');
  assert.equal(f.calls(), 0);
});
test('cancellation committed during processor lookup suppresses a stale authorization submission', async () => {
  const f = await fixture();
  const accepted = await f.start();
  const started = Promise.withResolvers<void>();
  const resumeLookup = Promise.withResolvers<void>();
  let submits = 0;
  const worker = f.restart({
    retentionMs: f.processor.retentionMs,
    lookup: async (input, signal) => {
      const outcome = await f.processor.lookup(input, signal);
      started.resolve();
      await resumeLookup.promise;
      return outcome;
    },
    submit: (input, signal) => {
      submits++;
      return f.processor.submit(input, signal);
    },
  });
  const pending = worker.payments.reconcile(f.ctx, accepted.attemptId!, s);
  await started.promise;
  try {
    await f.checkout.execute(f.c('cancel', 3), 'purchase', { kind: 'cancel' }, s);
  } finally {
    resumeLookup.resolve();
  }
  const result = await pending;
  assert.equal(submits, 0);
  assert.equal(result.status, 'pending');
  f.clock.advance(100);
  assert.equal((await f.checkout.resume(f.ctx, 'purchase', s)).state, 'cancelled');
  assert.equal((await f.payments.load(f.ctx, 'purchase', s))?.state, 'failed');
  assert.equal((await f.inventory.load(f.ctx, 'purchase', s))?.state, 'released');
  assert.equal((await f.cart.load(f.ctx, 'cart', s))?.status, 'open');
  assert.equal(f.calls(), 0);
});
test('refund compensation survives a crash at each commit, including the external effect', async () => {
  async function captured() {
    const f = await fixture();
    const x = await f.start();
    await f.payments.reconcile(f.ctx, x.attemptId!, s);
    await f.payments.execute(f.c('capture', 2), { kind: 'capture', paymentId: 'purchase' }, s);
    return f;
  }
  async function compensate(f: Awaited<ReturnType<typeof captured>>) {
    const checkout = f.restart().checkout;
    for (let i = 0; i < 6; i++) {
      const x = await checkout.resume(f.ctx, 'purchase', s);
      if (x.state === 'failed') return;
    }
    assert.fail('Expected compensation to finish');
  }
  const baseline = await captured();
  baseline.crash(0, false);
  await compensate(baseline);
  const boundaries = baseline.commits();
  assert.ok(boundaries >= 4);
  const events = (await baseline.db.read(baseline.ctx, null, 100, s)).items;
  const scheduled = events.find((event) => event.type === 'order.refund_scheduled');
  const reserved = events.find((event) => event.type === 'refund.pending');
  assert.ok(scheduled && reserved);
  assert.deepEqual(scheduled.operation, reserved.operation);
  for (const after of [false, true])
    for (let n = 1; n <= boundaries; n++) {
      const f = await captured();
      f.crash(n, after);
      await assert.rejects(compensate(f));
      assert.equal(f.isOffline(), true);
      f.restore();
      await compensate(f);
      assert.equal(f.calls(), 3);
      assert.equal((await f.cart.load(f.ctx, 'cart', s))?.status, 'open');
      assert.equal((await f.inventory.load(f.ctx, 'purchase', s))?.state, 'released');
      assert.equal(await f.orders.load(f.ctx, 'purchase', s), null);
      assert.equal(
        (await f.db.read(f.ctx, null, 100, s)).items.filter((e) => e.type === 'refund.succeeded')
          .length,
        1,
      );
    }
});
test('acceptance replay verifies the checkout, revision and accepted quote in the stored result', async () => {
  const f = await fixture();
  const accepted = await f.start();
  const action = f.accept(accepted.quoteDigest!);
  const replay = () => f.checkout.execute(f.c('accept', 2), 'purchase', action, s);
  const read = f.db.receipt.bind(f.db);
  const before = (await f.db.read(f.ctx, null, 100, s)).checkpoint;
  const mismatches: readonly JsonObject[] = [
    { tenant: 'foreign' },
    { id: 'another' },
    { version: accepted.version + 1 },
    { quoteDigest: 'f'.repeat(64) },
    { state: 'completed' },
    { attemptId: '0'.repeat(64) },
  ];
  for (const patch of mismatches) {
    f.db.receipt = async (...args) => {
      const receipt = await read(...args);
      return receipt && { ...receipt, result: { ...receipt.result, ...patch } };
    };
    await assert.rejects(replay(), { code: 'invalid' });
  }
  f.db.receipt = read;
  assert.deepEqual(await replay(), accepted);
  assert.deepEqual((await f.db.read(f.ctx, before, 100, s)).items, []);
  assert.equal(f.calls(), 0);
});
test('acceptance rejects stale prices, stock shortage, foreign handles and changed replay inputs atomically', async () => {
  const f = await fixture();
  await f.checkout.execute(f.c('create', 0), 'purchase', { kind: 'create', cartId: 'cart' }, s);
  const first = await f.checkout.execute(
    f.c('quote', 1),
    'purchase',
    { kind: 'quote', request: f.req },
    s,
  );
  const second = await f.checkout.execute(
    f.c('requote', 2),
    'purchase',
    { kind: 'quote', request: { ...f.req, rulesRevision: 'r2' } },
    s,
  );
  assert.notEqual(first.quoteDigest, second.quoteDigest);
  const accept = f.accept(second.quoteDigest!);
  assert.ok(accept.kind === 'accept' && accept.method);
  await assert.rejects(
    f.checkout.execute(f.c('old', 3), 'purchase', f.accept(first.quoteDigest!), s),
  );
  await assert.rejects(
    f.checkout.execute(
      f.c('foreign', 3),
      'purchase',
      { ...accept, method: { ...accept.method, tenant: 'other' } },
      s,
    ),
  );
  await assert.rejects(
    f.checkout.execute(
      f.c('short', 3),
      'purchase',
      { ...accept, allocations: [{ lineId: '1', location: 'east', quantity: 1 }] },
      s,
    ),
  );
  assert.equal((await f.cart.load(f.ctx, 'cart', s))?.status, 'open');
  assert.equal(await f.payments.load(f.ctx, 'purchase', s), null);
  assert.equal(await f.inventory.load(f.ctx, 'purchase', s), null);
  const results = await Promise.all(
    [1, 2].map(() => f.checkout.execute(f.c('accept', 3), 'purchase', accept, s)),
  );
  assert.deepEqual(results[0], results[1]);
  await assert.rejects(
    f.checkout.execute(
      f.c('accept', 3),
      'purchase',
      { ...accept, method: { ...accept.method, vaultId: 'vm_other' } },
      s,
    ),
    { code: 'idempotency' },
  );
  const finished = await Promise.allSettled([
    f.checkout.resume(f.ctx, 'purchase', s),
    f.checkout.resume(f.ctx, 'purchase', s),
  ]);
  assert.ok(finished.some((r) => r.status === 'fulfilled' && r.value.state === 'completed'));
  assert.equal(
    (await f.db.read(f.ctx, null, 100, s)).items.filter((e) => e.type === 'order.placed').length,
    1,
  );
});

test('a new cancellation cannot finalize checkout while a captured payment awaits refund', async () => {
  const f = await fixture();
  const accepted = await f.start();
  await f.payments.reconcile(f.ctx, accepted.attemptId!, s);
  await f.payments.execute(f.c('capture', 2), { kind: 'capture', paymentId: 'purchase' }, s);
  const pending = await f.checkout.resume(f.ctx, 'purchase', s);
  assert.equal(pending.state, 'compensating');
  assert.equal(pending.target, 'failed');
  await assert.rejects(
    f.checkout.execute(f.c('late_cancel', pending.version), 'purchase', { kind: 'cancel' }, s),
    { code: 'invalid' },
  );
  assert.deepEqual(await f.checkout.load(f.ctx, 'purchase', s), pending);
  const worker = f.restart().checkout;
  assert.deepEqual((await worker.recover(f.ctx, null, 10, s)).items, ['purchase']);
  assert.equal((await worker.load(f.ctx, 'purchase', s))?.state, 'failed');
  assert.deepEqual((await worker.recover(f.ctx, null, 10, s)).items, []);
  const payment = await f.payments.load(f.ctx, 'purchase', s);
  assert.ok(payment?.components.every((part) => part.returned === part.units));
  assert.equal((await f.cart.load(f.ctx, 'cart', s))?.status, 'open');
  assert.equal((await f.inventory.load(f.ctx, 'purchase', s))?.state, 'released');
  assert.equal(f.calls(), 3);
});

test('checkout cancellation and recovery reject an authorization belonging to another purchase', async () => {
  const f = await fixture('challenge');
  const checkout = await f.start();
  const amount = (await f.checkout.quoted(f.ctx, 'purchase', null, s)).totals.payable;
  const other = await f.payments.execute(
    f.c('checkout_authorize', 0),
    {
      kind: 'authorize',
      paymentId: 'other',
      account: 'merchant',
      method: { tenant: f.ctx.tenant, account: 'merchant', vaultId: 'vm_other' },
      amount,
      components: [{ id: 'invoice', amount, units: 1 }],
    },
    s,
  );
  const load = f.db.load.bind(f.db);
  f.db.load = async (...args) => {
    const row = await load(...args);
    return row && args[1].kind === 'checkout'
      ? { ...row, value: { ...row.value, attemptId: other.attemptId } }
      : row;
  };
  const checkpoint = (await f.db.read(f.ctx, null, 200, s)).checkpoint;
  await assert.rejects(
    f.checkout.execute(f.c('cancel', checkout.version), 'purchase', { kind: 'cancel' }, s),
    { code: 'invalid' },
  );
  await assert.rejects(f.checkout.resume(f.ctx, 'purchase', s), { code: 'invalid' });
  assert.deepEqual((await f.db.read(f.ctx, checkpoint, 200, s)).items, []);
  f.db.load = load;
  assert.deepEqual(await f.checkout.load(f.ctx, 'purchase', s), checkout);
  const waiting = await f.checkout.resume(f.ctx, 'purchase', s);
  assert.equal(waiting.state, 'awaiting_action');
  assert.ok(waiting.challengeRef && waiting.challengeRef !== other.challengeRef);
});

for (const repeat of [false, true]) {
  test(`checkout withholds a challenge when its ${repeat ? 'poll' : 'first'} acknowledgement arrives at expiry`, async () => {
    const f = await fixture('challenge');
    const accepted = await f.start();
    if (repeat) await f.checkout.resume(f.ctx, 'purchase', s);
    const commit = f.db.commit.bind(f.db);
    f.db.commit = async (...args) => {
      const receipt = await commit(...args);
      if (args[1].operation.namespace === 'checkout_resume') {
        f.db.commit = commit;
        f.clock.advance(accepted.deadline - f.clock.now());
      }
      return receipt;
    };
    await assert.rejects(f.checkout.resume(f.ctx, 'purchase', s), { code: 'expired' });
    assert.equal((await f.checkout.load(f.ctx, 'purchase', s))?.state, 'awaiting_action');
    const worker = f.restart().checkout;
    assert.deepEqual((await worker.recover(f.ctx, null, 10, s)).items, ['purchase']);
    assert.equal((await worker.load(f.ctx, 'purchase', s))?.target, 'expired');
    assert.equal((await f.inventory.load(f.ctx, 'purchase', s))?.state, 'expired');
    const quote = await worker.quoted(f.ctx, 'purchase', null, s);
    await f.processor.confirm(
      {
        tenant: f.ctx.tenant,
        paymentId: 'purchase',
        account: 'merchant',
        kind: 'authorize',
        attemptId: accepted.attemptId!,
        parent: null,
        amount: { currency: quote.currency, minor: String(quote.totals.payable.minor) },
      },
      false,
      s,
    );
    assert.equal((await worker.resume(f.ctx, 'purchase', s)).state, 'expired');
    assert.equal(await f.orders.load(f.ctx, 'purchase', s), null);
    assert.equal(f.calls(), 1);
  });
}

test('checkout accepts only the requested warehouse hold before locking the cart', async () => {
  const f = await fixture();
  await f.checkout.execute(f.c('create', 0), 'purchase', { kind: 'create', cartId: 'cart' }, s);
  const quoted = await f.checkout.execute(
    f.c('quote', 1),
    'purchase',
    { kind: 'quote', request: f.req },
    s,
  );
  const confirmation = () =>
    f.checkout.execute(f.c('accept', 2), 'purchase', f.accept(quoted.quoteDigest!), s);
  const prepare = f.inventory.prepareReserve.bind(f.inventory);
  const checkpoint = (await f.db.read(f.ctx, null, 100, s)).checkpoint;
  for (const mismatch of ['result', 'write', 'missing', 'stock', 'fact', 'due']) {
    f.inventory.prepareReserve = async (...args) => {
      const held = await prepare(...args);
      const wrong = {
        ...held.result,
        slices: held.result.slices.map((slice) => ({ ...slice, location: 'east' })),
      };
      if (mismatch === 'stock')
        return {
          ...held,
          change: {
            ...held.change,
            writes: held.change.writes.map((w) =>
              w.key.kind === 'stock' ? { ...w, value: { ...w.value, onHand: 9999 } } : w,
            ),
          },
        };
      if (mismatch === 'fact') return { ...held, change: { ...held.change, facts: [] } };
      if (mismatch === 'due') return { ...held, change: { ...held.change, due: [] } };
      if (mismatch === 'result') return { ...held, result: wrong };
      const writes =
        mismatch === 'missing'
          ? held.change.writes.filter((w) => w.key.kind !== 'reservation')
          : held.change.writes.map((w) =>
              w.key.kind === 'reservation' ? { ...w, value: wrong } : w,
            );
      return { ...held, change: { ...held.change, writes } };
    };
    await assert.rejects(confirmation(), { code: 'invalid' });
  }
  assert.deepEqual((await f.db.read(f.ctx, checkpoint, 100, s)).items, []);
  assert.equal((await f.cart.load(f.ctx, 'cart', s))?.status, 'open');
  assert.equal(await f.payments.load(f.ctx, 'purchase', s), null);
  assert.equal(await f.inventory.load(f.ctx, 'purchase', s), null);
  f.inventory.prepareReserve = prepare;
  assert.equal((await confirmation()).state, 'processing');
});

test('checkout rejects a validly hashed quote for different purchase terms before saving it', async () => {
  const f = await fixture();
  await f.checkout.execute(f.c('create', 0), 'purchase', { kind: 'create', cartId: 'cart' }, s);
  const price = () =>
    f.checkout.execute(f.c('quote', 1), 'purchase', { kind: 'quote', request: f.req }, s);
  const quote = f.quotes.quote.bind(f.quotes);
  const original = await quote(f.req, s);
  const different = await quote({ ...f.req, rulesRevision: 'other' }, s);
  const checkpoint = (await f.db.read(f.ctx, null, 100, s)).checkpoint;
  for (const changes of [
    { inputDigest: different.inputDigest },
    { cartId: 'other' },
    { rulesRevision: 'other' },
    { lines: original.lines.map((l) => ({ ...l, variantId: 'other' })) },
  ]) {
    const { digest: _, ...payload } = { ...original, ...changes };
    const digest = await quoteDigest(
      JSON.stringify(payload, (_key, v: unknown) => (typeof v === 'bigint' ? String(v) : v)),
      s,
    );
    f.quotes.quote = async () => ({ ...payload, digest });
    await assert.rejects(price(), { code: 'invalid' });
  }
  assert.equal(await f.db.load(f.ctx, { kind: 'checkout_quote', id: 'purchase' }, s), null);
  assert.deepEqual((await f.db.read(f.ctx, checkpoint, 100, s)).items, []);
  f.quotes.quote = quote;
  assert.equal((await price()).quoteDigest, original.digest);
});

test('reading a quote by digest detects a requote even when the first pricing command replays', async () => {
  const f = await fixture();
  await f.checkout.execute(f.c('create', 0), 'purchase', { kind: 'create', cartId: 'cart' }, s);
  const price = () =>
    f.checkout.execute(f.c('first', 1), 'purchase', { kind: 'quote', request: f.req }, s);
  const first = await price();
  const read = (digest: string) => f.checkout.quoted(f.ctx, 'purchase', digest, s);
  assert.equal((await read(first.quoteDigest!)).digest, first.quoteDigest);
  const load = f.db.load.bind(f.db);
  f.db.load = async (...args) => {
    if (args[1].kind === 'checkout_quote') {
      f.db.load = load;
      await f.checkout.execute(
        f.c('second', 2),
        'purchase',
        { kind: 'quote', request: { ...f.req, rulesRevision: 'r2' } },
        s,
      );
    }
    return load(...args);
  };
  await assert.rejects(read(first.quoteDigest!), { code: 'conflict' });
  assert.deepEqual(await price(), first);
  await assert.rejects(read(first.quoteDigest!), { code: 'conflict' });
  const latest = await f.checkout.quoted(f.ctx, 'purchase', null, s);
  assert.equal(latest.rulesRevision, 'r2');
  assert.deepEqual(await read(latest.digest), latest);
  f.db.load = async (...args) => {
    const row = await load(...args);
    return row && args[1].kind === 'checkout_quote' ? { ...row, value: { wire: '{}' } } : row;
  };
  await assert.rejects(read(latest.digest), { code: 'invalid' });
});

test('checkout rejects a prepared authorization for different terms before committing the hold', async () => {
  const f = await fixture();
  await f.checkout.execute(f.c('create', 0), 'purchase', { kind: 'create', cartId: 'cart' }, s);
  const quoted = await f.checkout.execute(
    f.c('quote', 1),
    'purchase',
    { kind: 'quote', request: f.req },
    s,
  );
  const accept = () =>
    f.checkout.execute(f.c('accept', 2), 'purchase', f.accept(quoted.quoteDigest!), s);
  const prepare = f.payments.prepareAuthorization.bind(f.payments);
  const checkpoint = (await f.db.read(f.ctx, null, 100, s)).checkpoint;
  for (const mismatch of [
    'amount',
    'account',
    'components',
    'method',
    'result',
    'missing attempt',
    'missing guard',
    'missing recovery',
    'late deadline',
  ]) {
    f.payments.prepareAuthorization = async (c, action, deadline, active) => {
      const amount = { ...action.amount, minor: 1n };
      if (mismatch === 'amount')
        return prepare(
          c,
          { ...action, amount, components: [{ id: 'item', units: 1, amount }] },
          deadline,
          active,
        );
      if (mismatch === 'account')
        return prepare(
          c,
          { ...action, account: 'other', method: { ...action.method, account: 'other' } },
          deadline,
          active,
        );
      if (mismatch === 'components')
        return prepare(
          c,
          { ...action, components: [{ id: 'other', units: 1, amount: action.amount }] },
          deadline,
          active,
        );
      if (mismatch === 'method')
        return prepare(
          c,
          { ...action, method: { ...action.method, vaultId: 'vm_other' } },
          deadline,
          active,
        );
      const payment = await prepare(c, action, deadline, active);
      if (mismatch === 'missing guard')
        return { ...payment, change: { ...payment.change, guards: [] } };
      if (mismatch === 'missing recovery')
        return { ...payment, change: { ...payment.change, due: [] } };
      if (mismatch === 'late deadline')
        return { ...payment, change: { ...payment.change, validUntil: deadline + 1 } };
      if (mismatch === 'result')
        return { ...payment, result: { ...payment.result, status: 'succeeded' } };
      return {
        ...payment,
        change: {
          ...payment.change,
          writes: payment.change.writes.filter((w) => w.key.kind !== 'payment_attempt'),
        },
      };
    };
    await assert.rejects(accept(), { code: 'invalid' });
  }
  assert.deepEqual((await f.db.read(f.ctx, checkpoint, 100, s)).items, []);
  assert.equal((await f.cart.load(f.ctx, 'cart', s))?.status, 'open');
  assert.equal(await f.inventory.load(f.ctx, 'purchase', s), null);
  assert.equal(await f.payments.load(f.ctx, 'purchase', s), null);
  assert.equal(f.calls(), 0);
  f.payments.prepareAuthorization = prepare;
  assert.equal((await accept()).state, 'processing');
});

test('a 100-line paid basket with freight and sales tax reaches placement', async () => {
  const f = await fixture('approve', false, 100);
  await f.start();
  assert.equal((await f.payments.load(f.ctx, 'purchase', s))?.components.length, 202);
  assert.equal((await f.checkout.resume(f.ctx, 'purchase', s)).state, 'completed');
  assert.equal((await f.orders.load(f.ctx, 'purchase', s))?.lines.length, 100);
});

test('checkout applies the configured payment and wire limits before saving the offer', async () => {
  const f = await fixture();
  const payments = new PaymentService(f.db, f.processor, f.clock, { components: 1 });
  await using checkout = new CheckoutService({ ...dependencies(f), payments });
  await checkout.execute(f.c('create', 0), 'purchase', { kind: 'create', cartId: 'cart' }, s);
  const price = (api: CheckoutService) =>
    api.execute(f.c('quote', 1), 'purchase', { kind: 'quote', request: f.req }, s);
  await assert.rejects(price(checkout), { code: 'capacity' });
  const original = await f.quotes.quote(f.req, s);
  let traversed = false;
  const huge = new Array<(typeof original.lines)[number]>(150000);
  Object.defineProperty(huge, 0, {
    get() {
      traversed = true;
      return original.lines[0];
    },
  });
  f.quotes.quote = async () => ({ ...original, lines: huge });
  await assert.rejects(price(f.checkout), { code: 'capacity' });
  assert.equal(traversed, false);
  assert.equal(await f.db.load(f.ctx, { kind: 'checkout_quote', id: 'purchase' }, s), null);
  assert.equal((await checkout.load(f.ctx, 'purchase', s))?.state, 'draft');
  await payments.close();
});

test('a quote the order service cannot place is refused before any payment exists', async () => {
  const f = await fixture('approve', false, 3);
  const orders = new OrderService({
    store: f.db,
    payments: f.payments,
    inventory: f.inventory,
    clock: f.clock,
    allocations: 1,
  });
  await using checkout = new CheckoutService({ ...dependencies(f), orders });
  await checkout.execute(f.c('create', 0), 'purchase', { kind: 'create', cartId: 'cart' }, s);
  await assert.rejects(
    checkout.execute(f.c('quote', 1), 'purchase', { kind: 'quote', request: f.req }, s),
    { code: 'capacity' },
  );
  assert.equal(await f.db.load(f.ctx, { kind: 'checkout_quote', id: 'purchase' }, s), null);
  assert.equal((await checkout.load(f.ctx, 'purchase', s))?.state, 'draft');
  assert.equal(await f.payments.load(f.ctx, 'purchase', s), null);
  assert.equal(f.calls(), 0);
  await orders.close();
});

test('checkout prices and saves the shipping offer the request selects', async () => {
  const f = await fixture();
  await f.checkout.execute(f.c('create', 0), 'purchase', { kind: 'create', cartId: 'cart' }, s);
  const request = { ...f.req, offer: 'ground-saver' };
  await f.checkout.execute(f.c('quote', 1), 'purchase', { kind: 'quote', request }, s);
  const quote = await f.checkout.quoted(f.ctx, 'purchase', null, s);
  assert.equal(quote?.service?.id, 'ground-saver');
  assert.equal(quote?.freight.charge.minor, 4n);
});

test('recovery advances past a failed checkout and retries it after its backoff', async () => {
  const f = await fixture();
  for (const name of ['a', 'b', 'c'])
    await f.checkout.execute(f.c('create', 0), name, { kind: 'create', cartId: 'cart' }, s);
  f.clock.advance(900000);
  const resume = f.checkout.resume.bind(f.checkout);
  f.checkout.resume = async (ctx, name, signal) => {
    if (name === 'a') throw Error('private adapter details');
    return resume(ctx, name, signal);
  };
  const first = await f.checkout.recover(f.ctx, null, 2, s);
  assert.deepEqual(first.failures, [{ id: 'a', code: 'internal', retry: 'reconcile' }]);
  assert.deepEqual(first.items, ['b']);
  assert.deepEqual(first.parked, []);
  assert.ok(first.next);
  assert.deepEqual((await f.checkout.recover(f.ctx, first.next, 2, s)).items, ['c']);
  assert.deepEqual(await f.checkout.recoveryStatus(f.ctx, 'a', s), {
    checkoutVersion: 1,
    failures: 1,
    parked: false,
    code: 'internal',
  });
  f.checkout.resume = resume;
  // The failed checkout waits out its backoff instead of repeating on every scan.
  assert.deepEqual((await f.checkout.recover(f.ctx, null, 2, s)).items, []);
  f.clock.advance(30000);
  assert.deepEqual((await f.checkout.recover(f.ctx, null, 2, s)).items, ['a']);
  assert.equal((await f.checkout.load(f.ctx, 'a', s))?.state, 'expired');
  assert.equal(await f.checkout.recoveryStatus(f.ctx, 'a', s), null);
});

test('quote wire budget counts the complete payload and preserves its digest at the boundary', async () => {
  const f = await fixture();
  const { digest, ...payload } = await f.quotes.quote(f.req, s);
  const wire = JSON.stringify(payload, (_, v: unknown) => (typeof v === 'bigint' ? String(v) : v));
  const bytes = new TextEncoder().encode(wire).length;
  const command = f.c('quote', 1);
  await f.checkout.execute(f.c('create', 0), 'purchase', { kind: 'create', cartId: 'cart' }, s);
  for (const snapshotBytes of [bytes - 1, bytes]) {
    await using checkout = new CheckoutService({ ...dependencies(f), snapshotBytes });
    const price = checkout.execute(command, 'purchase', { kind: 'quote', request: f.req }, s);
    if (snapshotBytes < bytes) await assert.rejects(price, { code: 'capacity' });
    else assert.equal((await price).quoteDigest, digest);
  }
  await using restarted = new CheckoutService({ ...dependencies(f), snapshotBytes: bytes - 1 });
  assert.equal((await restarted.quoted(f.ctx, 'purchase', digest, s)).digest, digest);
});

for (const nextOwner of [null, 'second_checkout']) {
  test(`expiry compensates an authorized checkout after its cart is unlocked (next owner ${nextOwner})`, async () => {
    const f = await fixture();
    const purchase = await f.start();
    await f.payments.reconcile(f.ctx, purchase.attemptId!, s);
    const cart = await f.cart.apply(
      f.c('unlock', purchase.cartVersion! + 1),
      'cart',
      { kind: 'unlock', checkoutId: purchase.id },
      s,
    );
    const expected =
      nextOwner === null
        ? cart
        : await f.cart.apply(
            f.c('lock_again', cart.version),
            'cart',
            { kind: 'lock', checkoutId: nextOwner, quotedVersion: cart.version },
            s,
          );
    f.clock.advance(purchase.deadline - f.clock.now());
    const { checkout } = f.restart();
    f.beforeNextCommit((change) => {
      assert.ok(
        change.guards.some(
          ({ key, expected: version }) =>
            key.kind === 'cart' && key.id === expected.id && version === expected.version,
        ),
      );
      assert.ok(change.writes.every(({ key }) => key.kind !== 'cart'));
    });
    assert.equal((await checkout.resume(f.ctx, purchase.id, s)).state, 'compensating');
    assert.equal((await checkout.resume(f.ctx, purchase.id, s)).state, 'expired');
    assert.equal((await f.payments.load(f.ctx, purchase.id, s))?.state, 'voided');
    assert.equal((await f.inventory.level(f.ctx, { sku: 'SKU', location: 'west' }, s))?.held, 0);
    assert.deepEqual(await f.cart.load(f.ctx, 'cart', s), expected);
    assert.deepEqual((await f.db.due(f.ctx, { queue: 'checkout_recovery' }, s)).items, []);
    assert.equal(f.calls(), 2);
  });
}

test('a mixed cart with 99 downloads and one split physical line reaches placement', async () => {
  const f = await fixture();
  const cart = await f.cart.apply(
    f.c('expand', 2),
    'cart',
    {
      kind: 'edit',
      edits: [
        { kind: 'set', lineId: '1', quantity: 2 },
        ...Array.from({ length: 99 }, () => ({
          kind: 'add' as const,
          variantId: 'download',
          quantity: 1,
        })),
      ],
    },
    s,
  );
  await f.inventory.adjust(f.c('seed_east', 0), { sku: 'SKU', location: 'east' }, 1, s);
  await f.checkout.execute(f.c('create', 0), 'purchase', { kind: 'create', cartId: 'cart' }, s);
  const quoted = await f.checkout.execute(
    f.c('quote', 1),
    'purchase',
    { kind: 'quote', request: { ...f.req, cartVersion: cart.version, lines: cart.lines } },
    s,
  );
  const allocations = ['west', 'east'].map((location) => ({ lineId: '1', location, quantity: 1 }));
  await f.checkout.execute(
    f.c('accept', 2),
    'purchase',
    {
      kind: 'accept',
      digest: quoted.quoteDigest!,
      allocations,
      method: { tenant: f.ctx.tenant, account: 'merchant', vaultId: 'vm_fixture' },
    },
    s,
  );
  assert.equal((await f.checkout.resume(f.ctx, 'purchase', s)).state, 'completed');
  const reservation = await f.inventory.load(f.ctx, 'purchase', s);
  assert.equal(reservation?.state, 'allocated');
  assert.deepEqual(
    reservation.slices.map(({ lineId, location, quantity }) => ({ lineId, location, quantity })),
    allocations,
  );
  assert.equal((await f.orders.load(f.ctx, 'purchase', s))?.lines.length, 100);
});
