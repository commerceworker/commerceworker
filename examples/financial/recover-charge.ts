import { MemoryCommerceStore } from '@commerce-primitives/events/testing';
import { currency, money } from '@commerce-primitives/money';
import { type PaymentProvider, PaymentService } from '@commerce-primitives/payment';
import { MemoryPaymentProcessor } from '@commerce-primitives/payment/testing';
import { signedBytes, WebhookVerifier } from '@commerce-primitives/security';
import { MemoryWebhookKeys } from '@commerce-primitives/security/testing';
import { type Context, id, requireValid } from '@commerce-primitives/util';
import { ManualClock } from '@commerce-primitives/util/testing';
import { acceptDelivery, processDelivery } from './webhook.ts';

export async function recoverCharge(signal: AbortSignal): Promise<void> {
  const ctx: Context = { tenant: id('shop'), correlation: id('purchase') };
  const clock = new ManualClock(100000),
    store = new MemoryCommerceStore(clock, { replayMs: 5 });
  const network = new MemoryPaymentProcessor(clock);
  let submits = 0;
  const unreliable: PaymentProvider = {
    retentionMs: network.retentionMs,
    lookup: (input, s) => network.lookup(input, s),
    submit: async (input, s) => {
      submits++;
      await network.submit(input, s);
      throw new Error('Response lost');
    },
  };
  const initial = new PaymentService(store, unreliable, clock);
  const amount = money(101n, currency('USD'));
  const pending = await initial.execute(
    { ctx, key: id('authorize'), expected: 0 },
    {
      kind: 'authorize',
      paymentId: 'order',
      account: 'merchant',
      method: { tenant: 'shop', account: 'merchant', vaultId: 'vm_example' },
      amount,
      components: [{ id: 'line', amount, units: 1 }],
    },
    signal,
  );
  requireValid(pending.status === 'pending');
  await initial.close(signal);
  const resumed = new PaymentService(store, unreliable, clock);
  const body = new TextEncoder().encode(JSON.stringify({ attemptId: pending.attemptId }));
  const generate = () =>
    crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256', length: 256 }, false, [
      'sign',
      'verify',
    ]);
  const [oldKey, newKey] = await Promise.all([generate(), generate()]);
  const fields = {
    version: 'v1' as const,
    deliveryId: 'delivery',
    keyId: 'rotation',
    timestamp: 100,
  };
  const base = { tenant: ctx.tenant, endpoint: 'payments', keyId: fields.keyId };
  const keys = new MemoryWebhookKeys([
    { ...base, from: 0, until: 101, key: oldKey },
    { ...base, from: 99, until: 200, key: newKey },
  ]);
  const verifier = new WebhookVerifier(keys, clock);
  async function deliver(key: CryptoKey, raw: Uint8Array): Promise<string> {
    const mac = await crypto.subtle.sign(
      'HMAC',
      key,
      signedBytes(ctx.tenant, base.endpoint, fields, raw),
    );
    const hex = Array.from(new Uint8Array(mac), (v) => v.toString(16).padStart(2, '0')).join('');
    return acceptDelivery(
      store,
      verifier,
      ctx,
      base.endpoint,
      'merchant',
      raw,
      `v=v1,id=delivery,kid=rotation,ts=100,mac=${hex}`,
      signal,
    );
  }
  try {
    const first = await deliver(oldKey, body);
    clock.advance(1000);
    requireValid((await deliver(newKey, body)) === first);
    await Promise.all([
      processDelivery(store, resumed, ctx, first, signal),
      processDelivery(store, resumed, ctx, first, signal),
    ]);
    requireValid(
      (await resumed.load(ctx, 'order', signal))?.state === 'authorized' && submits === 1,
    );
    clock.advance(10);
    requireValid((await deliver(newKey, body)) === first);
    requireValid(
      (await store.due(ctx, { queue: 'financial_webhooks' }, signal)).items.length === 0,
    );
    const audit = await store.read(ctx, null, 100, signal);
    requireValid(audit.items.filter((e) => e.type === 'delivery.accepted').length === 1);
    requireValid(audit.items.filter((e) => e.type === 'delivery.processed').length === 1);
    requireValid(audit.items.filter((e) => e.type === 'processor.claimed').length === 1);
    let conflict = false;
    try {
      await deliver(newKey, new TextEncoder().encode('{"attemptId":"changed"}'));
    } catch (error) {
      conflict = error instanceof Error && 'code' in error && error.code === 'idempotency';
    }
    requireValid(conflict);
  } finally {
    await verifier.close(signal);
    await keys.close(signal);
    await resumed.close(signal);
    await network.close(signal);
    await store.close(signal);
  }
}
