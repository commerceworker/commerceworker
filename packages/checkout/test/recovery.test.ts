import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  type CommerceStore,
  type EntityKey,
  runCommand,
  TimedStore,
  VersionConflictError,
  writeEntity,
} from '@commerceworker/events';
import { MemoryCommerceStore } from '@commerceworker/events/testing';
import { AbortedError, type Context, id } from '@commerceworker/util';
import { ManualClock } from '@commerceworker/util/testing';
import { CheckoutRecovery, type CheckoutResumer } from '../src/checkout-recovery.ts';

const s = new AbortController().signal;
const ctx = { tenant: id<'tenant'>('t'), correlation: id<'correlation'>('c') };
const queue = 'checkout_recovery';

async function setup(
  resume: CheckoutResumer['resume'],
  limits: Partial<{ pollMs: number; maxBackoffMs: number; maxFailures: number }> = {},
  wrap: (db: MemoryCommerceStore) => CommerceStore = (db) => db,
) {
  const clock = new ManualClock(1000),
    db = new MemoryCommerceStore(clock),
    store = new TimedStore(wrap(db), clock);
  const recovery = new CheckoutRecovery({
    store,
    clock,
    checkouts: { resume },
    maxPage: 10,
    pollMs: limits.pollMs ?? 1000,
    maxBackoffMs: limits.maxBackoffMs ?? 1500,
    maxFailures: limits.maxFailures ?? 4,
  });
  /** Writes a new checkout revision that is due now. */
  async function revise(checkoutId: string, expected: number): Promise<void> {
    const key: EntityKey = { kind: 'checkout', id: checkoutId };
    await runCommand(
      db,
      { ctx, key: id(`revise_${expected}`), expected },
      key,
      null,
      async () => ({
        result: { revised: true },
        change: {
          ...writeEntity(ctx, key, expected, { revision: expected + 1 }, 'test.revised', {}),
          due: [{ queue, key, dueAt: clock.now() }],
        },
      }),
      (r) => r,
      s,
    );
  }
  const due = async () => (await db.due(ctx, { queue }, s)).items.map((k) => k.id);
  return { clock, db, store, recovery, revise, due };
}
const failing: CheckoutResumer['resume'] = async () => {
  throw Error('adapter secret');
};

test('a failing checkout backs off exponentially, then parks for reconciliation', async (t) => {
  const f = await setup(failing);
  t.after(() => f.store.close());
  await f.revise('a', 0);
  const scan = () => f.recovery.recover(ctx, null, 10, s);
  const parked: string[] = [];
  const first = await scan();
  assert.deepEqual(first.failures, [{ id: 'a', code: 'internal', retry: 'reconcile' }]);
  assert.deepEqual(first.parked, []);
  // Backoff 1000, then 1500 (capped from 2000), then 1500; the fourth failure parks.
  for (const delay of [1000, 1500, 1500]) {
    assert.deepEqual(await f.due(), []);
    assert.deepEqual((await scan()).failures, []);
    f.clock.advance(delay - 1);
    assert.deepEqual(await f.due(), []);
    f.clock.advance(1);
    assert.deepEqual(await f.due(), ['a']);
    const page = await scan();
    assert.equal(page.failures.length, 1);
    parked.push(...page.parked);
  }
  assert.deepEqual(parked, ['a']);
  assert.deepEqual(await f.recovery.status(ctx, 'a', s), {
    checkoutVersion: 1,
    failures: 4,
    parked: true,
    code: 'internal',
  });
  f.clock.advance(86400000);
  assert.deepEqual(await f.due(), []);
  const events = (await f.db.read(ctx, null, 100, s)).items.map((e) => e.type);
  assert.equal(events.filter((e) => e === 'checkout.recovery_deferred').length, 3);
  assert.equal(events.filter((e) => e === 'checkout.recovery_parked').length, 1);
  assert.doesNotMatch(JSON.stringify(await f.db.read(ctx, null, 100, s)), /secret/);
});

test('the parked page reports the checkout and progress restarts the failure count', async (t) => {
  const f = await setup(failing, { maxFailures: 2 });
  t.after(() => f.store.close());
  await f.revise('a', 0);
  assert.deepEqual((await f.recovery.recover(ctx, null, 10, s)).parked, []);
  f.clock.advance(1000);
  assert.deepEqual((await f.recovery.recover(ctx, null, 10, s)).parked, ['a']);
  // A merchant fix that writes a new revision makes it due again with a fresh count.
  await f.revise('a', 1);
  assert.equal(await f.recovery.status(ctx, 'a', s), null);
  assert.deepEqual((await f.recovery.recover(ctx, null, 10, s)).parked, []);
  assert.deepEqual(await f.recovery.status(ctx, 'a', s), {
    checkoutVersion: 2,
    failures: 1,
    parked: false,
    code: 'internal',
  });
});

test('a backoff is fenced by the checkout revision it was recorded against', async (t) => {
  let revise: ((id: string, expected: number) => Promise<void>) | undefined;
  const f = await setup(failing, {}, (db) => ({
    load: (...a) => db.load(...a),
    receipt: (...a) => db.receipt(...a),
    due: (...a) => db.due(...a),
    commit: async (...a) => {
      // The checkout advances between the failure lookup and the backoff commit.
      if (a[1].operation.namespace === 'checkout_recovery' && revise) {
        const next = revise;
        revise = undefined;
        await next('a', 1);
      }
      return db.commit(...a);
    },
  }));
  t.after(() => f.store.close());
  await f.revise('a', 0);
  revise = f.revise;
  const page = await f.recovery.recover(ctx, null, 10, s);
  assert.equal(page.failures.length, 1);
  assert.deepEqual(page.parked, []);
  // The stale backoff did not land: no record, and the new revision stays due now.
  assert.equal(await f.recovery.status(ctx, 'a', s), null);
  assert.deepEqual(await f.due(), ['a']);
});

test('recovery rethrows its own cancellation and records an adapter cancellation', async (t) => {
  const controller = new AbortController();
  const f = await setup(async () => {
    controller.abort();
    throw Error('interrupted');
  });
  t.after(() => f.store.close());
  await f.revise('a', 0);
  await assert.rejects(f.recovery.recover(ctx, null, 10, controller.signal), { code: 'aborted' });
  assert.equal(await f.recovery.status(ctx, 'a', s), null);
  assert.deepEqual(await f.due(), ['a']);
  const inner = await setup(async () => {
    throw new AbortedError();
  });
  t.after(() => inner.store.close());
  await inner.revise('a', 0);
  // An adapter's own cancellation, with the sweep's signal still live, is one item's failure: it
  // is recorded and backed off instead of rejecting the page and blocking every later sweep.
  const page = await inner.recovery.recover(ctx, null, 10, s);
  assert.deepEqual(page.failures, [{ id: 'a', code: 'aborted', retry: 'never' }]);
  assert.equal((await inner.recovery.status(ctx, 'a', s))?.code, 'aborted');
  assert.deepEqual(await inner.due(), []);
  await assert.rejects(inner.recovery.recover(ctx, null, 1, AbortSignal.abort()), {
    code: 'aborted',
  });
});

test('version conflicts are skipped and page limits are validated', async (t) => {
  const seen: string[] = [];
  const f = await setup(async (_: Context, checkoutId: string) => {
    seen.push(checkoutId);
    if (checkoutId === 'a') throw new VersionConflictError();
  });
  t.after(() => f.store.close());
  await f.revise('a', 0);
  await f.revise('b', 0);
  const page = await f.recovery.recover(ctx, null, 10, s);
  assert.deepEqual(page, { items: ['b'], failures: [], parked: [], next: null });
  assert.equal(await f.recovery.status(ctx, 'a', s), null);
  for (const limit of [0, 11, 1.5, Number.NaN])
    await assert.rejects(f.recovery.recover(ctx, null, limit, s), { code: 'invalid' });
  await assert.rejects(f.recovery.recover(ctx, 5 as unknown as string, 1, s), { code: 'invalid' });
  assert.deepEqual(seen, ['a', 'b']);
});

test('recovery options are validated', async () => {
  const clock = new ManualClock();
  const store = new TimedStore(new MemoryCommerceStore(clock), clock);
  const base = {
    store,
    clock,
    checkouts: { resume: failing },
    maxPage: 1,
    pollMs: 1000,
    maxBackoffMs: 1000,
    maxFailures: 1,
  };
  assert.ok(new CheckoutRecovery(base));
  assert.throws(() => new CheckoutRecovery({ ...base, maxBackoffMs: 999 }), RangeError);
  assert.throws(() => new CheckoutRecovery({ ...base, maxFailures: 0 }), RangeError);
  assert.throws(
    () => new CheckoutRecovery({ ...base, checkouts: {} as CheckoutResumer }),
    TypeError,
  );
  await store.close();
});

test('a backoff never pushes a live checkout past its deadline', async (t) => {
  const f = await setup(failing, { pollMs: 1000, maxBackoffMs: 3_600_000, maxFailures: 8 });
  t.after(() => f.store.close());
  const key: EntityKey = { kind: 'checkout', id: 'live' };
  const deadline = f.clock.now() + 1500;
  const value = {
    id: 'live',
    tenant: 't',
    cartId: 'cart',
    version: 1,
    state: 'processing',
    deadline,
    quoteDigest: null,
    cartVersion: null,
    attemptId: null,
    target: null,
  };
  await runCommand(
    f.db,
    { ctx, key: id('seed'), expected: 0 },
    key,
    null,
    async () => ({
      result: { seeded: true },
      change: {
        ...writeEntity(ctx, key, 0, value, 'test.seeded', {}),
        due: [{ queue, key, dueAt: f.clock.now() }],
      },
    }),
    (r) => r,
    s,
  );
  await f.recovery.recover(ctx, null, 10, s);
  f.clock.advance(1000);
  assert.deepEqual((await f.recovery.recover(ctx, null, 10, s)).failures.length, 1);
  // The second backoff would be 2000 ms; the deadline is 500 ms away, so it is due at the deadline.
  f.clock.advance(499);
  assert.deepEqual(await f.due(), []);
  f.clock.advance(1);
  assert.deepEqual(await f.due(), ['live']);
});

test('a payment that needs reconciliation parks the checkout at once with a readable status', async (t) => {
  const { ReconciliationRequiredError } = await import('@commerceworker/payment');
  const f = await setup(
    async () => {
      throw new ReconciliationRequiredError();
    },
    { maxFailures: 8 },
  );
  t.after(() => f.store.close());
  await f.revise('a', 0);
  const page = await f.recovery.recover(ctx, null, 10, s);
  assert.deepEqual(page.failures, [{ id: 'a', code: 'reconciliation', retry: 'reconcile' }]);
  assert.deepEqual(page.parked, ['a']);
  f.clock.advance(86_400_000);
  assert.deepEqual(await f.due(), []);
  assert.deepEqual(await f.recovery.status(ctx, 'a', s), {
    checkoutVersion: 1,
    failures: 1,
    parked: true,
    code: 'reconciliation',
  });
});
