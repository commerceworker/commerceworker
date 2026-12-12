import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type CommerceStore, commandDigest, writeEntity } from '@commerceworker/events';
import { MemoryCommerceStore } from '@commerceworker/events/testing';
import { currency, money } from '@commerceworker/money';
import { PaymentService } from '@commerceworker/payment';
import { MemoryPaymentProcessor } from '@commerceworker/payment/testing';
import { signedBytes, WebhookVerifier } from '@commerceworker/security';
import { MemoryWebhookKeys } from '@commerceworker/security/testing';
import { id } from '@commerceworker/util';
import { ManualClock } from '@commerceworker/util/testing';
import { recoverCharge } from '../recover-charge.ts';
import { acceptDelivery, processDelivery } from '../webhook.ts';

test('lost processor reply, restart, key rotation and duplicate delivery produce one authorization', async () => {
  await recoverCharge(new AbortController().signal);
});

test('a delayed webhook accept recovers the durable winner after its command receipt expires', async () => {
  const signal = new AbortController().signal;
  const ctx = { tenant: id<'tenant'>('shop'), correlation: id<'correlation'>('test') };
  const clock = new ManualClock(100000);
  await using store = new MemoryCommerceStore(clock, { replayMs: 1 });
  const key = await crypto.subtle.generateKey(
    { name: 'HMAC', hash: 'SHA-256', length: 256 },
    false,
    ['sign', 'verify'],
  );
  await using keys = new MemoryWebhookKeys([
    { tenant: ctx.tenant, endpoint: 'payments', keyId: 'rotation', key, from: 0, until: 200 },
  ]);
  await using verifier = new WebhookVerifier(keys, clock);
  const accept = async (adapter: CommerceStore, deliveryId: string, attemptId: string) => {
    const body = new TextEncoder().encode(JSON.stringify({ attemptId }));
    const fields = { version: 'v1' as const, deliveryId, keyId: 'rotation', timestamp: 100 };
    const mac = await crypto.subtle.sign(
      'HMAC',
      key,
      signedBytes(ctx.tenant, 'payments', fields, body),
    );
    const hex = Array.from(new Uint8Array(mac), (byte) => byte.toString(16).padStart(2, '0')).join(
      '',
    );
    return acceptDelivery(
      adapter,
      verifier,
      ctx,
      'payments',
      'merchant',
      body,
      `v=v1,id=${deliveryId},kid=rotation,ts=100,mac=${hex}`,
      signal,
    );
  };
  for (const changed of [false, true]) {
    const deliveryId = changed ? 'changed' : 'same';
    let winner: string | undefined;
    const delayed: CommerceStore = {
      load: store.load.bind(store),
      receipt: store.receipt.bind(store),
      due: store.due.bind(store),
      commit: async (...args) => {
        winner = await accept(store, deliveryId, 'first');
        clock.advance(2);
        return store.commit(...args);
      },
    };
    const pending = accept(delayed, deliveryId, changed ? 'second' : 'first');
    if (changed) await assert.rejects(pending, { code: 'idempotency' });
    else assert.equal(await pending, winner);
  }
  const page = await store.read(ctx, null, 10, signal);
  assert.deepEqual(
    page.items.map((event) => event.type),
    ['delivery.accepted', 'delivery.accepted'],
  );
  assert.equal((await store.due(ctx, { queue: 'financial_webhooks' }, signal)).items.length, 2);
});

test('an expiry notification remains due through a processor outage and settles once on retry', async () => {
  const s = new AbortController().signal;
  const ctx = { tenant: id<'tenant'>('shop'), correlation: id<'correlation'>('delivery') };
  await using clock = new ManualClock();
  await using store = new MemoryCommerceStore(clock);
  await using processor = new MemoryPaymentProcessor(clock);
  await using initial = new PaymentService(store, processor, clock);
  const amount = money(12n, currency('USD'));
  const attempt = await initial.execute(
    { ctx, key: id('authorize'), expected: 0 },
    {
      kind: 'authorize',
      paymentId: 'order',
      account: 'merchant',
      method: { tenant: ctx.tenant, account: 'merchant', vaultId: 'vm_fixture' },
      amount,
      components: [{ id: 'line', amount, units: 1 }],
    },
    s,
  );
  const key = { kind: 'financial_delivery', id: 'job' };
  const { tenant, ...change } = writeEntity(
    ctx,
    key,
    0,
    { tenant: ctx.tenant, account: 'merchant', state: 'pending', attemptId: attempt.attemptId },
    'delivery.accepted',
    {},
  );
  const queue = 'financial_webhooks';
  await store.commit(
    ctx,
    {
      ...change,
      operation: { namespace: 'financial_delivery', target: key, key: id('accept') },
      due: [{ queue, key, dueAt: 0 }],
      digest: await commandDigest([tenant, key.id], s),
      result: { jobId: key.id },
    },
    s,
  );
  let observation: 'offline' | 'unknown' | 'expired' = 'offline';
  await using worker = new PaymentService(
    store,
    {
      retentionMs: processor.retentionMs,
      submit: processor.submit.bind(processor),
      lookup: async (input, signal) => {
        if (observation === 'offline') throw Error('offline');
        if (observation === 'unknown') return { ...input, status: 'unknown' };
        const reply = await processor.lookup(input, signal);
        assert.equal(reply.status, 'succeeded');
        return { ...input, kind: 'authorize', status: 'expired', externalId: reply.externalId };
      },
    },
    clock,
  );
  for (const failure of ['offline', 'unknown'] as const) {
    observation = failure;
    await assert.rejects(processDelivery(store, worker, ctx, key.id, s), { code: 'transient' });
    assert.equal((await store.load(ctx, key, s))?.value.state, 'pending');
    assert.deepEqual((await store.due(ctx, { queue }, s)).items, [key]);
  }
  observation = 'expired';
  await processDelivery(store, worker, ctx, key.id, s);
  await processDelivery(store, worker, ctx, key.id, s);
  assert.equal((await worker.load(ctx, 'order', s))?.state, 'expired');
  assert.equal((await store.load(ctx, key, s))?.value.state, 'done');
  assert.deepEqual((await store.due(ctx, { queue }, s)).items, []);
  const events = (await store.read(ctx, null, 100, s)).items;
  assert.equal(events.filter((e) => e.type === 'payment.authorization_expired').length, 1);
  assert.equal(events.filter((e) => e.type === 'delivery.processed').length, 1);
});
