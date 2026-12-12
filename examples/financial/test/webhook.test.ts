import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commandDigest, writeEntity } from '@commerceworker/events';
import { MemoryCommerceStore } from '@commerceworker/events/testing';
import { currency, money } from '@commerceworker/money';
import { PaymentService } from '@commerceworker/payment';
import { MemoryPaymentProcessor } from '@commerceworker/payment/testing';
import { signedBytes, WebhookVerifier } from '@commerceworker/security';
import { MemoryWebhookKeys } from '@commerceworker/security/testing';
import { id } from '@commerceworker/util';
import { ManualClock } from '@commerceworker/util/testing';
import { acceptDelivery, acceptRequest, processDelivery, readBounded } from '../webhook.ts';

const s = new AbortController().signal;
const ctx = { tenant: id<'tenant'>('shop'), correlation: id<'correlation'>('delivery') };
const queue = 'financial_webhooks';

async function setup() {
  const clock = new ManualClock(100000);
  const store = new MemoryCommerceStore(clock);
  const processor = new MemoryPaymentProcessor(clock);
  const payments = new PaymentService(store, processor, clock);
  const amount = money(12n, currency('USD'));
  const approval = await payments.execute(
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
  async function deliver(jobId: string, attemptId: string, account = 'merchant') {
    const key = { kind: 'financial_delivery', id: jobId };
    const { tenant, ...change } = writeEntity(
      ctx,
      key,
      0,
      { tenant: ctx.tenant, account, state: 'pending', attemptId },
      'delivery.accepted',
      {},
    );
    await store.commit(
      ctx,
      {
        ...change,
        operation: { namespace: 'financial_delivery', target: key, key: id('accept') },
        due: [{ queue, key, dueAt: 0 }],
        digest: await commandDigest([tenant, key.id], s),
        result: { jobId },
      },
      s,
    );
    return key;
  }
  return { clock, store, processor, payments, approval, deliver };
}

test('a signed delivery for an unknown or foreign attempt is rejected and leaves the queue', async () => {
  const { store, payments, approval, deliver } = await setup();
  const unknown = await deliver('unknown', 'no_such_attempt');
  const foreign = await deliver('foreign', approval.attemptId, 'other_account');
  assert.equal(await processDelivery(store, payments, ctx, unknown.id, s), 'rejected');
  assert.equal(await processDelivery(store, payments, ctx, foreign.id, s), 'rejected');
  assert.deepEqual((await store.due(ctx, { queue }, s)).items, []);
  for (const key of [unknown, foreign])
    assert.equal((await store.load(ctx, key, s))?.value.state, 'rejected');
  assert.equal(await processDelivery(store, payments, ctx, unknown.id, s), 'rejected');
  const events = (await store.read(ctx, null, 100, s)).items;
  assert.equal(events.filter((e) => e.type === 'delivery.rejected').length, 2);
  assert.equal((await payments.load(ctx, 'order', s))?.state, 'authorized');
});

test('a lookup that contradicts an approval parks the delivery for review', async () => {
  const { clock, store, processor, approval, deliver } = await setup();
  await using worker = new PaymentService(
    store,
    {
      retentionMs: processor.retentionMs,
      submit: processor.submit.bind(processor),
      lookup: async (input) => ({ ...input, status: 'missing' }),
    },
    clock,
  );
  const key = await deliver('contradicted', approval.attemptId);
  assert.equal(await processDelivery(store, worker, ctx, key.id, s), 'parked');
  assert.deepEqual((await store.due(ctx, { queue }, s)).items, []);
  assert.equal((await worker.load(ctx, 'order', s))?.state, 'authorized');
});

test('a confirmed expiry from the processor fixture completes the delivery', async () => {
  const { store, processor, payments, approval, deliver } = await setup();
  const row = await store.load(ctx, { kind: 'payment_attempt', id: approval.attemptId }, s);
  assert.ok(row);
  processor.answerLookups(row.value.lookup as never, 'pending');
  const key = await deliver('expiry', approval.attemptId);
  await assert.rejects(processDelivery(store, payments, ctx, key.id, s), { code: 'transient' });
  processor.answerLookups(row.value.lookup as never, null);
  await processor.expire(row.value.lookup as never, s);
  assert.equal(await processDelivery(store, payments, ctx, key.id, s), 'done');
  assert.equal((await payments.load(ctx, 'order', s))?.state, 'expired');
});

function stream(chunks: number[], onCancel?: () => void): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const size = chunks[i++];
      if (size === undefined) controller.close();
      else controller.enqueue(new Uint8Array(size).fill(97));
    },
    cancel() {
      onCancel?.();
    },
  });
}
test('readBounded refuses declared and undeclared oversize bodies', async () => {
  let cancelled = 0;
  const cancel = () => {
    cancelled++;
  };
  assert.equal((await readBounded(stream([4, 4]), '8', 8, s)).byteLength, 8);
  assert.equal((await readBounded(stream([4, 4]), null, 8, s)).byteLength, 8);
  assert.equal((await readBounded(null, null, 8, s)).byteLength, 0);
  await assert.rejects(readBounded(stream([4], cancel), '9', 8, s), { code: 'capacity' });
  assert.equal(cancelled, 1);
  await assert.rejects(readBounded(stream([4, 4, 1, 100], cancel), null, 8, s), {
    code: 'capacity',
  });
  assert.equal(cancelled, 2);
  // An understated length is still cut off at the cap.
  await assert.rejects(readBounded(stream([4, 4, 4], cancel), '4', 8, s), { code: 'capacity' });
  await assert.rejects(readBounded(stream([4]), '5', 8, s), { code: 'invalid' });
  await assert.rejects(readBounded(stream([4]), '-1', 8, s), { code: 'invalid' });
  await assert.rejects(readBounded(stream([4]), null, 8, AbortSignal.abort()), { code: 'aborted' });
  const controller = new AbortController();
  const hanging = new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}) });
  const reading = readBounded(hanging, null, 8, controller.signal);
  controller.abort();
  await assert.rejects(reading, { code: 'aborted' });
});

test('an HTTP handler reads a bounded body before verifying it', async () => {
  const clock = new ManualClock(100000);
  await using store = new MemoryCommerceStore(clock);
  const key = await crypto.subtle.generateKey(
    { name: 'HMAC', hash: 'SHA-256', length: 256 },
    false,
    ['sign', 'verify'],
  );
  await using keys = new MemoryWebhookKeys([
    { tenant: ctx.tenant, endpoint: 'payments', keyId: 'k', key, from: 0, until: 200 },
  ]);
  await using verifier = new WebhookVerifier(keys, clock);
  const sign = async (body: Uint8Array) => {
    const f = { version: 'v1' as const, deliveryId: 'd1', keyId: 'k', timestamp: 100 };
    const mac = await crypto.subtle.sign('HMAC', key, signedBytes(ctx.tenant, 'payments', f, body));
    const hex = Array.from(new Uint8Array(mac), (b) => b.toString(16).padStart(2, '0')).join('');
    return `v=v1,id=d1,kid=k,ts=100,mac=${hex}`;
  };
  const body = new TextEncoder().encode(JSON.stringify({ attemptId: 'a1' }));
  const request = new Request('https://example.test/hooks', {
    method: 'POST',
    body,
    headers: { 'commerce-signature': await sign(body) },
  });
  const jobId = await acceptRequest(store, verifier, ctx, 'payments', 'merchant', request, s);
  assert.equal((await store.due(ctx, { queue }, s)).items[0]?.id, jobId);
  const large = new Request('https://example.test/hooks', {
    method: 'POST',
    body: new Uint8Array(2048),
    headers: { 'commerce-signature': 'v=v1', 'content-length': '2048' },
  });
  await assert.rejects(acceptRequest(store, verifier, ctx, 'payments', 'merchant', large, s), {
    code: 'capacity',
  });
  const garbage = new TextEncoder().encode('{not json');
  await assert.rejects(
    acceptDelivery(store, verifier, ctx, 'payments', 'merchant', garbage, await sign(garbage), s),
    { code: 'invalid' },
  );
});

test('body reader bounds empty chunks and does not await a stalled cancel', async () => {
  const empty = new ReadableStream<Uint8Array>({
    pull(c) {
      c.enqueue(new Uint8Array());
    },
  });
  await assert.rejects(readBounded(empty, null, 32, s, { maxChunks: 2 }), { code: 'capacity' });
  const stuck = new ReadableStream<Uint8Array>({ cancel: () => new Promise<void>(() => {}) });
  await assert.rejects(readBounded(stuck, '33', 32, s), { code: 'capacity' });
});
