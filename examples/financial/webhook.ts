import {
  type CommerceStore,
  checkedVersion,
  commandDigest,
  IdempotencyConflictError,
  type Snapshot,
  VersionConflictError,
  writeEntity,
} from '@commerce-primitives/events';
import type { PaymentService } from '@commerce-primitives/payment';
import { signatureFields, type WebhookVerifier } from '@commerce-primitives/security';
import {
  type Context,
  context,
  fields,
  id,
  identifier,
  requireValid,
} from '@commerce-primitives/util';

// One trusted endpoint configuration selects its tenant and processor account.
export async function acceptDelivery(
  store: CommerceStore,
  verifier: WebhookVerifier,
  input: Context,
  endpoint: string,
  account: string,
  raw: Uint8Array,
  header: string,
  signal: AbortSignal,
): Promise<string> {
  const ctx = Object.freeze(context(input));
  identifier(account);
  const delivery = await verifier.verify(ctx, endpoint, raw, signatureFields(header), signal);
  const body = delivery.body;
  requireValid(body.length <= 1024);
  let message: unknown;
  try {
    message = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    throw new TypeError('Invalid notification');
  }
  fields(message, ['attemptId']);
  const attemptId = identifier(message.attemptId);
  const jobId = await commandDigest([ctx.tenant, endpoint, delivery.deliveryId], signal),
    key = { kind: 'financial_delivery', id: jobId };
  const value = {
    tenant: ctx.tenant,
    endpoint,
    account,
    digest: delivery.digest,
    attemptId,
    state: 'pending',
  };
  function matches(row: Snapshot | null): boolean {
    checkedVersion(row, key);
    if (!row) return false;
    requireValid(
      row.value.tenant === ctx.tenant &&
        row.value.endpoint === endpoint &&
        (row.value.state === 'pending' || row.value.state === 'done'),
    );
    if (row.value.digest !== delivery.digest || row.value.account !== account)
      throw new IdempotencyConflictError();
    requireValid(row.value.attemptId === attemptId);
    return true;
  }
  if (matches(await store.load(ctx, key, signal))) return jobId;
  const { tenant, ...batch } = writeEntity(ctx, key, 0, value, 'delivery.accepted', { attemptId });
  requireValid(tenant === ctx.tenant);
  const digest = await commandDigest([account, delivery.digest], signal);
  try {
    await store.commit(
      ctx,
      {
        ...batch,
        due: [{ queue: 'financial_webhooks', key, dueAt: 0 }],
        operation: { namespace: 'financial_delivery', target: key, key: id('accept') },
        digest,
        result: { jobId },
      },
      signal,
    );
  } catch (error) {
    if (!(error instanceof VersionConflictError) || !matches(await store.load(ctx, key, signal)))
      throw error;
  }
  return jobId;
}
export async function processDelivery(
  store: CommerceStore,
  payments: PaymentService,
  input: Context,
  jobId: string,
  signal: AbortSignal,
): Promise<void> {
  const ctx = context(input),
    key = { kind: 'financial_delivery', id: identifier(jobId) },
    row = await store.load(ctx, key, signal);
  checkedVersion(row, key);
  requireValid(row && row.value.tenant === ctx.tenant);
  if (row.value.state === 'done') return;
  requireValid(row.value.state === 'pending');
  const attemptId = identifier(row.value.attemptId);
  await payments.reconcile(ctx, attemptId, signal, identifier(row.value.account));
  const { tenant, ...batch } = writeEntity(
    ctx,
    key,
    row.version,
    { ...row.value, state: 'done' },
    'delivery.processed',
    { attemptId },
  );
  requireValid(tenant === ctx.tenant);
  try {
    await store.commit(
      ctx,
      {
        ...batch,
        operation: { namespace: 'financial_delivery', target: key, key: id('finish') },
        due: [{ queue: 'financial_webhooks', key, dueAt: null }],
        digest: await commandDigest([jobId, 'done'], signal),
        result: { jobId },
      },
      signal,
    );
  } catch (error) {
    if (
      !(error instanceof VersionConflictError) ||
      (await store.load(ctx, key, signal))?.value.state !== 'done'
    )
      throw error;
  }
}
