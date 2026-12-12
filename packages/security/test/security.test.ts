import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  signatureFields,
  signedBytes,
  type VerificationKey,
  WebhookVerifier,
} from '@commerceworker/security';
import { MemoryWebhookKeys, testWebhookKeySource } from '@commerceworker/security/testing';
import { CapacityError, CommerceError, id } from '@commerceworker/util';
import { ManualClock } from '@commerceworker/util/testing';
import { verificationKey } from '../src/envelope.ts';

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
  await testWebhookKeySource((rows, options) => new MemoryWebhookKeys(rows, options), signal);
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
  assert.deepEqual(signatureFields(header, header.length), signatureFields(header));
  assert.throws(() => signatureFields(header, header.length - 1), { code: 'invalid' });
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
  for (const [body, ts, code] of [
    [raw, 100, 'internal'],
    [raw, 98, 'verification'],
    [new Uint8Array(4), 100, 'verification'],
  ] as const)
    await assert.rejects(
      v.verify(ctx, 'payments', body, { ...signatureFields(header), timestamp: ts }, signal),
      (error) =>
        error instanceof CommerceError &&
        !JSON.stringify(error).includes('CANARY') &&
        !error.message.includes('CANARY') &&
        !String(error.stack).includes('CANARY') &&
        !JSON.stringify(error.cause ?? null).includes('CANARY') &&
        error.code === code,
    );
  await v.close();
});

test('operational failures deny with their own codes; bad deliveries deny as verification', async () => {
  const clock = new ManualClock(100000),
    row = await fixture(),
    raw = new Uint8Array([0, 255, 12]),
    fields = signatureFields(header);
  const failing = (failure: unknown) => ({
    keys: async (): Promise<readonly VerificationKey[]> => {
      throw failure;
    },
  });
  for (const [source, code] of [
    [failing(new CapacityError()), 'capacity'],
    [failing(new CommerceError('timeout')), 'timeout'],
    [failing(new CommerceError('transient')), 'transient'],
    [failing(new CommerceError('internal')), 'internal'],
    [failing(new CommerceError('closed')), 'closed'],
    [failing(new TypeError('boom')), 'internal'],
    [failing('not an error'), 'internal'],
    [failing(new CommerceError('invalid')), 'verification'],
    [failing(new CommerceError('conflict')), 'verification'],
    [{ keys: async () => 'rows' }, 'verification'],
    [{ keys: async () => [null] }, 'verification'],
    [{ keys: async () => [{ ...row, key: {} }] }, 'verification'],
    [{ keys: async () => [{ ...row, extra: 1 }] }, 'verification'],
    [{ keys: async () => [{ ...row, until: row.from }] }, 'verification'],
  ] as const) {
    const v = new WebhookVerifier(source as never, clock);
    await assert.rejects(v.verify(ctx, 'payments', raw, fields, signal), { code });
    await v.close();
  }
  const capacityError = new CapacityError();
  const v = new WebhookVerifier(failing(capacityError), clock);
  await assert.rejects(
    v.verify(ctx, 'payments', raw, fields, signal),
    (e) => e instanceof CommerceError && e.code === 'capacity' && e !== capacityError,
  );
  await v.close();
  // The verifier's own concurrency bound refuses with capacity.
  let release = () => {};
  const blocked = new WebhookVerifier(
    {
      keys: () =>
        new Promise<readonly VerificationKey[]>((resolve) => {
          release = () => resolve([row]);
        }),
    },
    clock,
    { concurrency: 1 },
  );
  const first = blocked.verify(ctx, 'payments', raw, fields, signal);
  await assert.rejects(blocked.verify(ctx, 'payments', raw, fields, signal), { code: 'capacity' });
  release();
  assert.equal((await first).deliveryId, 'abc');
  // A deadline that passes while the key source is pending is a timeout, not a verification.
  const slow = new WebhookVerifier(
    {
      keys: (_c, _e, _k, s) =>
        new Promise((_, reject) => s.addEventListener('abort', () => reject(s.reason))),
    },
    clock,
    { timeoutMs: 10 },
  );
  const pending = slow.verify(ctx, 'payments', raw, fields, signal);
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
  clock.advance(10);
  await assert.rejects(pending, { code: 'timeout' });
  await slow.close();
  await assert.rejects(slow.verify(ctx, 'payments', raw, fields, signal), { code: 'closed' });
  await assert.rejects(blocked.verify(ctx, 'payments', raw, fields, AbortSignal.abort()), {
    code: 'aborted',
  });
  await blocked.close();
  // A clock that misbehaves is an internal failure.
  const broken = new WebhookVerifier(new MemoryWebhookKeys([row]), {
    now: () => Number.NaN,
    sleep: clock.sleep.bind(clock),
  } as never);
  await assert.rejects(broken.verify(ctx, 'payments', raw, fields, signal), { code: 'internal' });
  await broken.close();
});

test('runtime envelope inputs refuse with CommerceError and limits are validated', async () => {
  const row = await fixture();
  for (const call of [
    () => signedBytes('shop', 'payments', null as never, new Uint8Array()),
    () => verificationKey(null as never),
    () => verificationKey({ ...row, key: null } as never),
    () => verificationKey({ ...row, key: { algorithm: {} } } as never),
    () => verificationKey({ ...row, from: '1' } as never),
    () => signatureFields(null as never),
  ])
    assert.throws(call, (e) => e instanceof CommerceError && e.code === 'invalid');
  const keys = new MemoryWebhookKeys([row]);
  for (const limits of [{ unknown: 1 }, { candidates: 0 }, { candidates: 65 }, { skewSeconds: -1 }])
    assert.throws(() => new WebhookVerifier(keys, new ManualClock(0), limits as never));
  await keys.close();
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
