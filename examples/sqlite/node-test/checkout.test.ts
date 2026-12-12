import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { type TestContext, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { InventoryService } from '@commerce-primitives/inventory';
import {
  type AttemptLookup,
  type PaymentProvider,
  PaymentService,
} from '@commerce-primitives/payment';
import { MemoryPaymentProcessor } from '@commerce-primitives/payment/testing';
import { type Context, id, SystemClock } from '@commerce-primitives/util';
import { checkoutServices } from '../../checkout/purchase.ts';
import { basketWithClock } from '../../quotes/basket.ts';
import { checkoutStep } from '../checkout.ts';
import { SqliteCommerceStore } from '../sqlite-store.ts';

const ctx: Context = { tenant: id('shop'), correlation: id('audit') };
const signal = new AbortController().signal;
const amount = { currency: 'USD', minor: '129' };
const placed = {
  checkout: 'completed',
  cart: 'converted',
  reservation: 'allocated',
  payment: 'authorized',
  order: 'placed',
  amount,
};
async function database(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'sqlite-checkout-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'commerce.sqlite');
}
function cli(step: 'accept' | 'recover', file: string): unknown {
  const path = fileURLToPath(new URL('../checkout.ts', import.meta.url));
  return JSON.parse(
    execFileSync(process.execPath, [path, step, file], { encoding: 'utf8', timeout: 10000 }),
  );
}
test('a separate process places an accepted SQLite checkout and repeated recovery leaves its audit unchanged', async (t) => {
  const file = await database(t);
  assert.deepEqual(cli('accept', file), {
    checkout: 'processing',
    cart: 'locked',
    reservation: 'held',
    payment: 'authorizing',
    order: null,
    amount,
  });
  assert.deepEqual(cli('recover', file), placed);
  await using store = new SqliteCommerceStore(file);
  const events = (await store.read(ctx, null, 100, signal)).items;
  for (const type of ['processor.claimed', 'order.placed', 'checkout.completed'])
    assert.equal(events.filter((e) => e.type === type).length, 1);
  assert.deepEqual((await store.due(ctx, { queue: 'checkout_recovery' }, signal)).items, []);
  assert.deepEqual((await store.due(ctx, { queue: 'payment_recovery' }, signal)).items, []);
  assert.deepEqual(cli('recover', file), placed);
  assert.deepEqual((await store.read(ctx, null, 100, signal)).items, events);
});
test('a restarted SQLite worker looks up an authorization after the processor response is lost', async (t) => {
  const file = await database(t);
  cli('accept', file);
  await using clock = new SystemClock();
  await using processor = new MemoryPaymentProcessor(clock);
  let submits = 0;
  const provider: PaymentProvider = {
    retentionMs: processor.retentionMs,
    lookup: (input, s) => processor.lookup(input, s),
    submit: async (input, s) => {
      submits++;
      const reply = await processor.submit(input, s);
      assert.equal(reply.status, 'succeeded');
      throw new Error('Lost response');
    },
  };
  {
    await using store = new SqliteCommerceStore(file);
    await using payments = new PaymentService(store, provider, clock);
    const p = await payments.load(ctx, 'purchase', signal);
    assert.ok(p?.active);
    assert.equal((await payments.reconcile(ctx, p.active, signal)).status, 'pending');
  }
  assert.deepEqual(await checkoutStep(file, 'recover', clock, provider, signal), placed);
  assert.equal(submits, 1);
});

test('two SQLite recovery connections converge when both submit the same authorization', async (t) => {
  const file = await database(t);
  cli('accept', file);
  await using clock = new SystemClock();
  await using processor = new MemoryPaymentProcessor(clock, { records: 1 });
  const gate = Promise.withResolvers<void>();
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    gate.resolve();
  }, 5000);
  t.after(() => clearTimeout(timeout));
  const attempts: string[] = [];
  const authorizations: string[] = [];
  const provider: PaymentProvider = {
    retentionMs: processor.retentionMs,
    lookup: (input, s) => processor.lookup(input, s),
    submit: async (input, s) => {
      attempts.push(input.attemptId);
      if (attempts.length === 2) gate.resolve();
      await gate.promise;
      const reply = await processor.submit(input, s);
      if (reply.status === 'succeeded' && reply.externalId) authorizations.push(reply.externalId);
      return reply;
    },
  };
  const recover = () => checkoutStep(file, 'recover', clock, provider, signal);
  const workers = await Promise.all([recover(), recover()]);
  assert.deepEqual(workers, [placed, placed]);
  assert.equal(timedOut, false, 'both connections must reach submit before either proceeds');
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0], attempts[1]);
  assert.equal(authorizations.length, 2);
  assert.equal(authorizations[0], authorizations[1]);
  await using store = new SqliteCommerceStore(file);
  const events = (await store.read(ctx, null, 100, signal)).items;
  for (const type of ['processor.claimed', 'order.placed', 'checkout.completed'])
    assert.equal(events.filter((event) => event.type === type).length, 1);
  for (const queue of ['checkout_recovery', 'payment_recovery'])
    assert.deepEqual((await store.due(ctx, { queue }, signal)).items, []);
});

test('recovery records an existing authorization after a SQLite writer blocks its commit', async (t) => {
  const file = await database(t);
  cli('accept', file);
  await using store = new SqliteCommerceStore(file);
  await using clock = new SystemClock();
  await using processor = new MemoryPaymentProcessor(clock);
  const blocker = new DatabaseSync(file);
  const attempts: string[] = [];
  const recovered: string[] = [];
  const provider: PaymentProvider = {
    retentionMs: processor.retentionMs,
    lookup: async (input, s) => {
      const reply = await processor.lookup(input, s);
      if (reply.status === 'succeeded') recovered.push(input.attemptId);
      return reply;
    },
    submit: async (input, s) => {
      attempts.push(input.attemptId);
      const reply = await processor.submit(input, s);
      assert.equal(reply.status, 'succeeded');
      blocker.exec('BEGIN IMMEDIATE');
      return reply;
    },
  };
  const recover = () => checkoutStep(file, 'recover', clock, provider, signal);
  try {
    await assert.rejects(recover(), { code: 'transient' });
    assert.equal(attempts.length, 1);
    const events = (await store.read(ctx, null, 100, signal)).items;
    assert.ok(
      !events.some((event) => event.type === 'processor.claimed' || event.type === 'order.placed'),
    );
    for (const queue of ['checkout_recovery', 'payment_recovery'])
      assert.equal((await store.due(ctx, { queue }, signal)).items.length, 1);
  } finally {
    blocker.close();
  }
  assert.deepEqual(await recover(), placed);
  assert.equal(attempts.length, 1);
  assert.deepEqual(recovered, attempts);
  for (const queue of ['checkout_recovery', 'payment_recovery'])
    assert.deepEqual((await store.due(ctx, { queue }, signal)).items, []);
});

test('SQLite persists the stock release and cart unlock before a fresh worker finalizes a decline', async (t) => {
  const file = await database(t);
  cli('accept', file);
  await using clock = new SystemClock();
  await using processor = new MemoryPaymentProcessor(clock, { authorization: 'decline' });
  const pending = await checkoutStep(file, 'recover', clock, processor, signal);
  assert.equal(pending.checkout, 'compensating');
  assert.equal(pending.reservation, 'released');
  assert.equal(pending.cart, 'open');
  assert.equal(pending.order, null);

  const failed = {
    checkout: 'failed',
    cart: 'open',
    reservation: 'released',
    payment: 'failed',
    order: null,
    amount,
  };
  assert.deepEqual(cli('recover', file), failed);
  await using store = new SqliteCommerceStore(file);
  await using inventory = new InventoryService(store, clock);
  const stock = await inventory.level(ctx, { location: 'west', sku: 'SKU' }, signal);
  assert.ok(stock);
  assert.deepEqual([stock.onHand, stock.held, stock.allocated], [1, 0, 0]);
  for (const queue of ['checkout_recovery', 'payment_recovery'])
    assert.deepEqual((await store.due(ctx, { queue }, signal)).items, []);
  const audit = await store.read(ctx, null, 100, signal);
  assert.deepEqual(cli('recover', file), failed);
  assert.deepEqual(await store.read(ctx, null, 100, signal), audit);
});

test('a reopened SQLite checkout resumes the original customer challenge after confirmation', async (t) => {
  const file = await database(t);
  cli('accept', file);
  await using clock = new SystemClock();
  await using processor = new MemoryPaymentProcessor(clock, { authorization: 'challenge' });
  const submitted: AttemptLookup[] = [];
  const provider: PaymentProvider = {
    retentionMs: processor.retentionMs,
    lookup: (input, s) => processor.lookup(input, s),
    submit: (input, s) => {
      const { tenant, account, paymentId, attemptId, kind, parent, amount } = input;
      submitted.push({ tenant, account, paymentId, attemptId, kind, parent, amount });
      return processor.submit(input, s);
    },
  };
  const recover = () => checkoutStep(file, 'recover', clock, provider, signal);
  const waiting = await recover();
  assert.deepEqual(waiting, {
    checkout: 'awaiting_action',
    cart: 'locked',
    reservation: 'held',
    payment: 'requires_action',
    order: null,
    amount,
  });
  assert.equal(submitted.length, 1);

  const { options } = basketWithClock(1, clock, Number.MAX_SAFE_INTEGER);
  await using store = new SqliteCommerceStore(file);
  const services = checkoutServices(options, store, provider);
  try {
    const action = await services.checkout.resume(ctx, 'purchase', signal);
    assert.equal(action.state, 'awaiting_action');
    assert.ok(action.challengeRef);
    await processor.confirm(submitted[0]!, true, signal);
    assert.equal((await services.checkout.resume(ctx, 'purchase', signal)).state, 'processing');
    assert.deepEqual(await recover(), placed);
    assert.equal(submitted.length, 1);
    const events = (await store.read(ctx, null, 100, signal)).items;
    assert.ok(!JSON.stringify(events).includes(action.challengeRef));
    assert.equal(events.filter((event) => event.type === 'order.placed').length, 1);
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
