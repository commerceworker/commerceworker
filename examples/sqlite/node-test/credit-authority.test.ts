import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { CommerceError, type Context, id } from '@commerceworker/util';
import {
  type CreditAuthority,
  type CreditRequest,
  cancelCredit,
  creditRequestId,
  requestCredit,
} from '../../post-purchase/purchase-credit.ts';
import { SqliteCreditAuthority } from '../credit-authority.ts';
import { SqliteCommerceStore } from '../sqlite-store.ts';

const ctx: Context = { tenant: id('shop'), correlation: id('test') };
const signal = new AbortController().signal;
const order: CreditRequest = {
  account: 'buyer',
  purchaseOrder: 'po1',
  revision: 1,
  netDays: 30,
  currency: 'USD',
  minor: '7000',
  quoteDigest: 'a'.repeat(64),
};

test('direct ERP reservation debits the tenant and amount supplied at entry', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const erp = new SqliteCreditAuthority(db);
  const other: Context = { ...ctx, tenant: id('other') };
  const caller = { ...ctx };
  const terms = { ...order };
  const balance = (scope: Context) =>
    db
      .prepare('SELECT available FROM credit_accounts WHERE tenant=? AND account=?')
      .get(scope.tenant, order.account)?.available;
  for (const scope of [ctx, other]) {
    db.prepare('INSERT INTO credit_accounts VALUES (?,?,?,?,?)').run(
      scope.tenant,
      order.account,
      order.currency,
      order.netDays,
      '10000',
    );
  }
  const key = await creditRequestId(ctx, order.account, order.purchaseOrder, signal);
  const pending = erp.reserve(caller, key, terms, signal);
  caller.tenant = other.tenant;
  terms.minor = '1';
  const decision = await pending;
  assert.equal(decision.status, 'approved');
  assert.equal(balance(ctx), '3000');
  assert.equal(balance(other), '10000');
  assert.deepEqual(await erp.lookup(ctx, key, signal), decision);
  assert.equal(await erp.lookup(other, key, signal), null);
  assert.deepEqual(await erp.reserve(ctx, key, order, signal), decision);
  assert.equal(balance(ctx), '3000');
});

test('competing POs share the ERP limit and an ambiguous approval can be recovered and released once', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'purchase-credit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const commerceFile = join(dir, 'commerce.sqlite'),
    erpFile = join(dir, 'erp.sqlite');
  {
    await using store = new SqliteCommerceStore(commerceFile);
    const db = new DatabaseSync(erpFile);
    try {
      const erp = new SqliteCreditAuthority(db);
      db.prepare('INSERT INTO credit_accounts VALUES (?,?,?,?,?)').run(
        ctx.tenant,
        order.account,
        'USD',
        30,
        '10000',
      );
      const loseReply: CreditAuthority = {
        lookup: (c, key, s) => erp.lookup(c, key, s),
        release: (c, key, digest, s) => erp.release(c, key, digest, s),
        reserve: async (c, key, input, s) => {
          assert.ok(await store.load(c, { kind: 'credit_request', id: key }, s));
          const reply = await erp.reserve(c, key, input, s);
          if (reply.status === 'approved') throw Error('Lost ERP acknowledgement');
          return reply;
        },
      };
      const results = await Promise.allSettled(
        [order, { ...order, purchaseOrder: 'po2' }].map((po) =>
          requestCredit(store, loseReply, ctx, po, signal),
        ),
      );
      const lost = results.filter((r) => r.status === 'rejected');
      assert.equal(lost.length, 1);
      assert.match(String(lost[0]?.reason), /Lost ERP acknowledgement/);
      const declined = results.find((r) => r.status === 'fulfilled');
      assert.equal(declined?.value.status, 'declined');
    } finally {
      db.close();
    }
  }
  await using store = new SqliteCommerceStore(commerceFile);
  const db = new DatabaseSync(erpFile);
  try {
    const erp = new SqliteCreditAuthority(db);
    const lookupOnly: CreditAuthority = {
      lookup: (c, key, s) => erp.lookup(c, key, s),
      release: (c, key, digest, s) => erp.release(c, key, digest, s),
      reserve: async () => assert.fail('Recovery must find the original decision'),
    };
    const available = () =>
      db
        .prepare('SELECT available FROM credit_accounts WHERE tenant=? AND account=?')
        .get(ctx.tenant, order.account)?.available;
    for (const changes of [{ currency: 'EUR' }, { netDays: 60 }]) {
      await assert.rejects(
        requestCredit(
          store,
          erp,
          ctx,
          {
            ...order,
            purchaseOrder: changes.currency ? 'wrong-currency' : 'wrong-terms',
            ...changes,
          },
          signal,
        ),
        { code: 'invalid' },
      );
    }
    assert.equal(available(), '3000');
    const requests = [order, { ...order, purchaseOrder: 'po2' }];
    const replies = await Promise.all(
      requests.map((po) => requestCredit(store, lookupOnly, ctx, po, signal)),
    );
    const index = replies.findIndex((r) => r.status === 'approved');
    assert.ok(index >= 0);
    const approval = replies[index]!,
      approvedOrder = requests[index]!;
    await assert.rejects(
      requestCredit(store, erp, ctx, { ...approvedOrder, minor: '7001' }, signal),
      { code: 'idempotency' },
    );
    await assert.rejects(erp.release(ctx, approval.requestId, '0'.repeat(64), signal), {
      code: 'idempotency',
    });
    assert.equal(
      await erp.lookup({ ...ctx, tenant: id('other') }, approval.requestId, signal),
      null,
    );
    assert.equal(available(), '3000');
    for (let i = 0; i < 2; i++)
      assert.equal(
        (await erp.release(ctx, approval.requestId, approval.digest, signal)).status,
        'released',
      );
    assert.equal(available(), '10000');
    assert.equal(
      (await requestCredit(store, lookupOnly, ctx, approvedOrder, signal)).status,
      'released',
    );
    assert.equal(
      (await requestCredit(store, erp, ctx, { ...order, purchaseOrder: 'po3' }, signal)).status,
      'approved',
    );
  } finally {
    db.close();
  }
});

for (const approvedFirst of [true, false]) {
  test(`credit release survives lost acknowledgement when cancellation arrives ${approvedFirst ? 'after' : 'before'} ERP reservation`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'cancel-credit-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const commerceFile = join(dir, 'commerce.sqlite'),
      erpFile = join(dir, 'erp.sqlite');
    await using store = new SqliteCommerceStore(commerceFile);
    const db = new DatabaseSync(erpFile);
    t.after(() => db.close());
    const erp = new SqliteCreditAuthority(db);
    db.prepare('INSERT INTO credit_accounts VALUES (?,?,?,?,?)').run(
      ctx.tenant,
      order.account,
      'USD',
      30,
      '10000',
    );
    const started = Promise.withResolvers<string>();
    const resume = Promise.withResolvers<void>();
    const delayed: CreditAuthority = {
      lookup: (c, k, s) => erp.lookup(c, k, s),
      release: (c, k, d, s) => erp.release(c, k, d, s),
      reserve: async (c, k, r, s) => {
        const early = approvedFirst ? await erp.reserve(c, k, r, s) : null;
        started.resolve(k);
        await resume.promise;
        return early ?? erp.reserve(c, k, r, s);
      },
    };
    const purchase = requestCredit(store, delayed, ctx, order, signal);
    const requestId = await started.promise;
    try {
      const loseReply: CreditAuthority = {
        ...delayed,
        release: async (c, k, d, s) => {
          await erp.release(c, k, d, s);
          throw Error('Lost release acknowledgement');
        },
      };
      await assert.rejects(
        cancelCredit(store, loseReply, ctx, requestId, signal),
        /Lost release acknowledgement/,
      );
      await using reopened = new SqliteCommerceStore(commerceFile);
      const connection = new DatabaseSync(erpFile);
      try {
        const restarted = new SqliteCreditAuthority(connection);
        const queue = { queue: 'credit_release' };
        const work = await reopened.due(ctx, queue, signal);
        assert.deepEqual(work.items, [{ kind: 'credit_request', id: requestId }]);
        assert.equal(
          (await cancelCredit(reopened, restarted, ctx, work.items[0]!.id, signal)).status,
          'released',
        );
        assert.deepEqual((await reopened.due(ctx, queue, signal)).items, []);
        assert.equal(
          (await requestCredit(reopened, restarted, ctx, order, signal)).status,
          'released',
        );
      } finally {
        connection.close();
      }
    } finally {
      resume.resolve();
    }
    const result = await purchase;
    assert.equal(result.status, 'released');
    assert.equal((await erp.lookup(ctx, requestId, signal))?.status, 'released');
    assert.equal(
      db
        .prepare('SELECT available FROM credit_accounts WHERE tenant=? AND account=?')
        .get(ctx.tenant, order.account)?.available,
      '10000',
    );
    assert.deepEqual(await cancelCredit(store, erp, ctx, requestId, signal), result);
    assert.equal(
      (await store.read(ctx, null, 50, signal)).items.filter(
        (e) => e.type === 'credit.release_confirmed',
      ).length,
      1,
    );
  });
}

test('a writer-lock collision on the last credit is transient and the retry lets exactly one PO win', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'credit-race-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'erp.sqlite');
  const left = new DatabaseSync(file),
    right = new DatabaseSync(file);
  t.after(() => {
    left.close();
    right.close();
  });
  const first = new SqliteCreditAuthority(left),
    second = new SqliteCreditAuthority(right);
  left
    .prepare('INSERT INTO credit_accounts VALUES (?,?,?,?,?)')
    .run(ctx.tenant, order.account, order.currency, order.netDays, '10000');
  const po2 = { ...order, purchaseOrder: 'po2' };
  const [key1, key2] = await Promise.all(
    [order, po2].map((po) => creditRequestId(ctx, po.account, po.purchaseOrder, signal)),
  );
  right.exec('BEGIN IMMEDIATE');
  await assert.rejects(first.reserve(ctx, key1!, order, signal), (error: unknown) => {
    assert.ok(error instanceof CommerceError);
    assert.equal(error.code, 'transient');
    assert.equal(error.retry, 'retry');
    assert.deepEqual(error.cause, { code: 'internal', retry: 'reconcile' });
    return true;
  });
  await assert.rejects(first.release(ctx, key1!, 'b'.repeat(64), signal), { code: 'transient' });
  right.exec('ROLLBACK');
  assert.equal(await first.lookup(ctx, key1!, signal), null);
  const decisions = await Promise.all([
    first.reserve(ctx, key1!, order, signal),
    second.reserve(ctx, key2!, po2, signal),
  ]);
  assert.deepEqual(decisions.map((d) => d.status).sort(), ['approved', 'declined']);
  assert.equal(
    right
      .prepare('SELECT available FROM credit_accounts WHERE tenant=? AND account=?')
      .get(ctx.tenant, order.account)?.available,
    '3000',
  );
  assert.deepEqual(await second.lookup(ctx, key1!, signal), decisions[0]);
});
