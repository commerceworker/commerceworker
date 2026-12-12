import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  signatureFields,
  type VerificationKey,
  WebhookVerifier,
} from '@commerce-primitives/security';
import { MemoryWebhookKeys, testWebhookKeySource } from '@commerce-primitives/security/testing';
import { id } from '@commerce-primitives/util';
import { ManualClock } from '@commerce-primitives/util/testing';

const signal = new AbortController().signal,
  ctx = { tenant: id<'tenant'>('shop'), correlation: id<'correlation'>('test') };
const mac = 'e52e3cc744917b5e1aa6b7f9e45fea3ed4e20cf0154dbc473d5cd0edbf20d93a';
const header = `v=v1,id=abc,kid=key,ts=100,mac=${mac}`;
async function fixture() {
  const key = await crypto.subtle.importKey(
    'raw',
    Uint8Array.from({ length: 32 }, (_, i) => i),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  return { tenant: 'shop', endpoint: 'payments', keyId: 'key', key, from: 50, until: 200 };
}
test('key-source contract and independent binary HMAC framing vector', async () => {
  await testWebhookKeySource((rows) => new MemoryWebhookKeys(rows), signal);
  const row = await fixture(),
    clock = new ManualClock(100000);
  const keys = new MemoryWebhookKeys([{ ...row, until: 100 }, row]);
  const verifier = new WebhookVerifier(keys, clock);
  const raw = new Uint8Array([0, 255, 12]),
    fields = signatureFields(header);
  const pending = verifier.verify(ctx, 'payments', raw, fields, signal);
  raw[0] = 7;
  const verified = await pending;
  assert.deepEqual(Array.from(verified.body), [0, 255, 12]);
  for (const [endpoint, h, body] of [
    ['payments', fields, raw],
    ['other', fields, verified.body],
    ['payments', { ...fields, deliveryId: 'other' }, verified.body],
    ['payments', { ...fields, timestamp: 101 }, verified.body],
  ] as const)
    await assert.rejects(verifier.verify(ctx, endpoint, body, h, signal), { code: 'verification' });
  clock.advance(100000);
  await assert.rejects(verifier.verify(ctx, 'payments', verified.body, fields, signal), {
    code: 'verification',
  });
  await assert.rejects(verifier.verify(ctx, 'payments', raw, fields, AbortSignal.abort()));
  await verifier[Symbol.asyncDispose]();
  await keys.close();
});
test('malformed headers, excessive candidates, wrong scope, skew and source errors fail closed', async () => {
  for (const invalid of [
    `${header},ts=100`,
    header.replace('ts=100', 'ts=00'),
    header.replace('v=v1', 'v=v2'),
    header.replace(mac, 'DEAD'),
    'x'.repeat(2049),
  ])
    assert.throws(() => signatureFields(invalid));
  const clock = new ManualClock(100000),
    row = await fixture(),
    raw = new Uint8Array([0, 255, 12]);
  for (const rows of [
    [row, row, row],
    [row, { ...row, tenant: 'someone' }],
    [],
  ] as VerificationKey[][]) {
    const v = new WebhookVerifier({ keys: async () => rows }, clock);
    await assert.rejects(v.verify(ctx, 'payments', raw, signatureFields(header), signal), {
      code: 'verification',
    });
    await v.close();
  }
  const v = new WebhookVerifier(
    {
      keys: async () => {
        throw new Error('CANARY');
      },
    },
    clock,
    { bodyBytes: 3, skewSeconds: 1 },
  );
  for (const [body, ts] of [
    [raw, 100],
    [raw, 98],
    [new Uint8Array(4), 100],
  ] as const)
    await assert.rejects(
      v.verify(ctx, 'payments', body, { ...signatureFields(header), timestamp: ts }, signal),
      (error) =>
        error instanceof Error &&
        !JSON.stringify(error).includes('CANARY') &&
        'code' in error &&
        error.code === 'verification',
    );
  await v.close();
});

test('verified delivery retains the authenticated bytes when handlers share it across rotation', async () => {
  const active = await fixture();
  const previous = await crypto.subtle.importKey(
    'raw',
    new Uint8Array(32),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  await using keys = new MemoryWebhookKeys([{ ...active, key: previous }, active]);
  await using verifier = new WebhookVerifier(keys, new ManualClock(100000));
  const original = new Uint8Array([0, 255, 12]);
  const delivery = await verifier.verify(
    ctx,
    'payments',
    original,
    signatureFields(header),
    signal,
  );
  const firstHandler = delivery.body;
  firstHandler.fill(0);
  const secondHandler = delivery.body;
  assert.deepEqual(secondHandler, original);
  const digest = await crypto.subtle.digest('SHA-256', Uint8Array.from(secondHandler));
  assert.equal(
    Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join(''),
    delivery.digest,
  );
});
