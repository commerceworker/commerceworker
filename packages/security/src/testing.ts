export { MemoryWebhookKeys } from '../testing/memory-webhook-keys.ts';

import { type Context, checkAbort, id, requireValid } from '@commerce-primitives/util';
import { expectRefusal } from '@commerce-primitives/util/testing';
import type { VerificationKey, WebhookKeySource } from './envelope.ts';
export async function testWebhookKeySource(
  create: (rows: readonly VerificationKey[]) => WebhookKeySource,
  signal: AbortSignal,
): Promise<void> {
  checkAbort(signal);
  const ctx: Context = { tenant: id('shop'), correlation: id('test') };
  const key = await crypto.subtle.generateKey(
    { name: 'HMAC', hash: 'SHA-256', length: 256 },
    false,
    ['verify'],
  );
  const base = {
    tenant: ctx.tenant,
    endpoint: 'processor',
    keyId: 'rotate',
    from: 0,
    until: 10,
    key,
  };
  const source = create([base, { ...base, from: 5, until: 20 }]);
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
  await expectRefusal((s) => source.keys(ctx, 'processor', 'rotate', s), AbortSignal.abort());
}
