import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { MemoryPaymentProcessor } from '@commerceworker/payment/testing';
import { id, SystemClock } from '@commerceworker/util';
import { acceptPurchase, checkoutServices } from '../../checkout/purchase.ts';
import { basketWithClock } from '../../quotes/basket.ts';
import { exportDispatchPage, SqliteShipmentReceiver } from '../dispatch-export.ts';
import { SqliteCommerceStore } from '../sqlite-store.ts';

test('ERP acceptance survives a process exit before the dispatch checkpoint is saved', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dispatch-export-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, 'shop.sqlite'),
    progress = join(dir, 'progress.sqlite'),
    erp = join(dir, 'erp.sqlite');
  const signal = new AbortController().signal;
  await using clock = new SystemClock();
  await using processor = new MemoryPaymentProcessor(clock);
  await using store = new SqliteCommerceStore(source);
  const { options, request } = basketWithClock(1, clock, Number.MAX_SAFE_INTEGER);
  const services = checkoutServices(options, store, processor);
  t.after(() => Promise.all(Object.values(services).map((service) => service.close())));
  const { ctx } = request;
  const c = (key: string, expected: number) => ({ ctx, expected, key: id<'command'>(key) });
  await acceptPurchase(services, request, signal);
  await services.checkout.recover(ctx, null, 50, signal);
  await services.payments.execute(
    c('capture', 2),
    { kind: 'capture', paymentId: 'purchase' },
    signal,
  );
  const lines = [{ lineId: '1', location: 'west', quantity: 1 }];
  const allocated = await services.orders.apply(
    c('allocate', 1),
    'purchase',
    { kind: 'allocate', fulfillmentId: 'shipment', lines },
    signal,
  );
  await services.orders.apply(
    c('dispatch', allocated.version),
    'purchase',
    { kind: 'dispatch', fulfillmentId: 'shipment' },
    signal,
  );

  const run = (mode: string) =>
    spawnSync(
      process.execPath,
      [fileURLToPath(new URL('./run-dispatch.ts', import.meta.url)), source, progress, erp, mode],
      { encoding: 'utf8', timeout: 10000 },
    );
  const lost = run('crash');
  assert.equal(lost.status, 75, lost.stderr);
  const saved = new DatabaseSync(progress);
  const received = new DatabaseSync(erp);
  try {
    assert.equal(saved.prepare('SELECT checkpoint FROM dispatch_export_progress').get(), undefined);
    const shipments = () => received.prepare('SELECT * FROM invoice_shipments').all();
    const original = shipments();
    assert.equal(original.length, 1);
    assert.deepEqual(JSON.parse(String(original[0]?.lines)), lines);
    const retried = run('resume');
    assert.equal(retried.status, 0, retried.stderr);
    const report = JSON.parse(retried.stdout);
    assert.equal(report.deliveries, 1);
    assert.equal(typeof report.checkpoint, 'string');
    assert.equal(
      saved
        .prepare('SELECT checkpoint FROM dispatch_export_progress WHERE tenant = ?')
        .get(ctx.tenant)?.checkpoint,
      report.checkpoint,
    );
    const idle = run('resume');
    assert.equal(idle.status, 0, idle.stderr);
    assert.deepEqual(JSON.parse(idle.stdout), { deliveries: 0, checkpoint: report.checkpoint });
    const receiver = new SqliteShipmentReceiver(received);
    await assert.rejects(
      receiver.recordDispatch(
        {
          tenant: ctx.tenant,
          orderId: 'purchase',
          fulfillmentId: 'shipment',
          lines: [{ lineId: '1', location: 'west', quantity: 2 }],
        },
        signal,
      ),
      { code: 'idempotency' },
    );
    assert.deepEqual(shipments(), original);
  } finally {
    received.close();
    saved.close();
  }
});

test('a delayed worker cannot overwrite progress saved by another exporter', async () => {
  const progress = new DatabaseSync(':memory:');
  const signal = new AbortController().signal;
  const ctx = { tenant: id<'tenant'>('shop'), correlation: id<'correlation'>('test') };
  try {
    const complete = Promise.withResolvers<string>();
    const slow = exportDispatchPage(progress, { forwardPage: () => complete.promise }, ctx, signal);
    const save = (next: string) =>
      exportDispatchPage(progress, { forwardPage: async () => next }, ctx, signal);
    assert.equal(await save('first'), 'first');
    complete.resolve('first');
    await assert.rejects(slow, { code: 'conflict' });
    const late = Promise.withResolvers<string>();
    const stale = exportDispatchPage(progress, { forwardPage: () => late.promise }, ctx, signal);
    await save('second');
    await save('third');
    late.resolve('second');
    await assert.rejects(stale, { code: 'conflict' });
    assert.equal(
      progress.prepare('SELECT checkpoint FROM dispatch_export_progress').get()?.checkpoint,
      'third',
    );
  } finally {
    progress.close();
  }
});

test('a delayed acknowledgement saves progress for the tenant that started the export', async () => {
  const progress = new DatabaseSync(':memory:');
  const ctx = { tenant: id<'tenant'>('first'), correlation: id<'correlation'>('request') };
  const ack = Promise.withResolvers<string>();
  try {
    const pending = exportDispatchPage(
      progress,
      { forwardPage: () => ack.promise },
      ctx,
      new AbortController().signal,
    );
    ctx.tenant = id('second');
    ack.resolve('first-page');
    assert.equal(await pending, 'first-page');
    const records = progress
      .prepare('SELECT tenant, checkpoint FROM dispatch_export_progress')
      .all();
    assert.deepEqual(
      records.map((row) => [row.tenant, row.checkpoint]),
      [['first', 'first-page']],
    );
  } finally {
    progress.close();
  }
});

test('receiver and checkpoint report writer-lock contention as transient and succeed on retry', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dispatch-lock-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'erp.sqlite');
  const signal = new AbortController().signal;
  const ctx = { tenant: id<'tenant'>('shop'), correlation: id<'correlation'>('run') };
  const db = new DatabaseSync(file),
    blocker = new DatabaseSync(file);
  t.after(() => {
    db.close();
    blocker.close();
  });
  const receiver = new SqliteShipmentReceiver(db);
  const notice = {
    tenant: ctx.tenant,
    orderId: 'purchase',
    fulfillmentId: 'shipment',
    lines: [{ lineId: '1', location: 'west', quantity: 1 }],
  };
  const worker = { forwardPage: async () => 'cursor' };
  await exportDispatchPage(db, { forwardPage: async () => null }, ctx, signal);
  blocker.exec('BEGIN IMMEDIATE');
  await assert.rejects(receiver.recordDispatch(notice, signal), { code: 'transient' });
  await assert.rejects(exportDispatchPage(db, worker, ctx, signal), { code: 'transient' });
  blocker.exec('ROLLBACK');
  await receiver.recordDispatch(notice, signal);
  await receiver.recordDispatch(notice, signal);
  assert.equal(await exportDispatchPage(db, worker, ctx, signal), 'cursor');
  await assert.rejects(receiver.recordDispatch({ ...notice, orderId: 'not valid' }, signal), {
    code: 'invalid',
  });
});
