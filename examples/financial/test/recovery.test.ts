import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CommerceStore } from '@commerce-primitives/events';
import { MemoryCommerceStore } from '@commerce-primitives/events/testing';
import { signedBytes, WebhookVerifier } from '@commerce-primitives/security';
import { MemoryWebhookKeys } from '@commerce-primitives/security/testing';
import { id } from '@commerce-primitives/util';
import { ManualClock } from '@commerce-primitives/util/testing';
import { recoverCharge } from '../recover-charge.ts';
import { acceptDelivery } from '../webhook.ts';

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
