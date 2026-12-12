export { MemoryWebhookKeys } from '../testing/memory-webhook-keys.ts';

import {
  CapacityError,
  CommerceError,
  type Context,
  checkAbort,
  id,
  requireValid,
} from '@commerceworker/util';
import { expectRefusal, ManualClock } from '@commerceworker/util/testing';
import {
  type SignatureFields,
  signedBytes,
  type VerificationKey,
  type WebhookKeySource,
} from './envelope.ts';
import { WebhookVerifier } from './webhook-verifier.ts';

export interface KeySourceOptions {
  /** The most candidate rows one lookup may return. The suite passes 2. */
  readonly candidates: number;
}

/**
 * Conformance suite for a `WebhookKeySource`. `create` receives fixture rows and a candidate limit.
 * Validity `from` and `until` are Unix epoch seconds.
 */
export async function testWebhookKeySource(
  create: (rows: readonly VerificationKey[], options: KeySourceOptions) => WebhookKeySource,
  signal: AbortSignal,
): Promise<void> {
  checkAbort(signal);
  const options: KeySourceOptions = { candidates: 2 };
  const ctx: Context = { tenant: id('shop'), correlation: id('test') };
  const key = await crypto.subtle.generateKey(
    { name: 'HMAC', hash: 'SHA-256', length: 256 },
    false,
    ['sign', 'verify'],
  );
  const base = {
    tenant: ctx.tenant,
    endpoint: 'processor',
    keyId: 'rotate',
    from: 0,
    until: 10,
    key,
  };
  const source = create([base, { ...base, from: 5, until: 20 }], options);
  const keys = await source.keys(ctx, 'processor', 'rotate', signal);
  requireValid(keys.length === 2 && keys.some((k) => k.from === 5 && k.until === 20));
  for (const [tenant, endpoint, kid] of [
    ['other', 'processor', 'rotate'],
    ['shop', 'other', 'rotate'],
    ['shop', 'processor', 'missing'],
  ] as const)
    requireValid(
      !(await source.keys({ ...ctx, tenant: id(tenant) }, endpoint, kid, signal)).length,
    );
  await expectRefusal(
    (s) => source.keys(ctx, 'processor', 'rotate', s),
    AbortSignal.abort(),
    'aborted',
  );

  // Bounded candidates: more matching rows than the limit is refused, never truncated silently.
  const crowded = create([base, { ...base, from: 1 }, { ...base, from: 2 }], options);
  await expectRefusal((s) => crowded.keys(ctx, 'processor', 'rotate', s), signal, 'capacity');

  // Signs a delivery at `ts` (seconds) and verifies it through a WebhookVerifier at `now` (seconds).
  const deliver = async (keySource: WebhookKeySource, ts: number, now: number) => {
    const header: SignatureFields = {
      version: 'v1',
      deliveryId: 'delivery',
      keyId: 'rotate',
      timestamp: ts,
      mac: '0'.repeat(64),
    };
    const body = new Uint8Array([1, 2, 3]);
    const mac = new Uint8Array(
      await crypto.subtle.sign('HMAC', key, signedBytes(ctx.tenant, 'processor', header, body)),
    );
    const signed = {
      ...header,
      mac: Array.from(mac, (v) => v.toString(16).padStart(2, '0')).join(''),
    };
    const verifier = new WebhookVerifier(keySource, new ManualClock(now * 1000));
    try {
      return await verifier.verify(ctx, 'processor', body, signed, signal);
    } finally {
      await verifier.close();
    }
  };
  const code = async (call: Promise<unknown>) => {
    try {
      await call;
    } catch (error) {
      if (!(error instanceof CommerceError)) throw new Error('Verification refused untyped');
      return error.code;
    }
    throw new Error('Verification accepted a delivery it must deny');
  };

  // Validity is half-open in epoch seconds: a key verifies inside it and is expired at `until`.
  const live = create([{ ...base, from: 100, until: 200 }], options);
  requireValid((await deliver(live, 150, 150)).deliveryId === 'delivery');
  requireValid((await code(deliver(live, 199, 200))) === 'verification');
  const expired = create([{ ...base, from: 100, until: 150 }], options);
  requireValid((await code(deliver(expired, 150, 150))) === 'verification');
  requireValid((await code(deliver(expired, 149, 151))) === 'verification');
  requireValid((await code(deliver(source, 30, 30))) === 'verification');

  // A failing lookup denies verification and reports an operational code, never success.
  const failing = (failure: unknown): WebhookKeySource => ({
    keys: async () => {
      throw failure;
    },
  });
  for (const [failure, expected] of [
    [new Error('source down'), 'internal'],
    [new CapacityError(), 'capacity'],
    [new CommerceError('transient'), 'transient'],
    [new CommerceError('closed'), 'closed'],
    [new CommerceError('invalid'), 'verification'],
  ] as const)
    requireValid((await code(deliver(failing(failure), 150, 150))) === expected);
}
