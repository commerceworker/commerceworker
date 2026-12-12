import {
  type CommerceStore,
  checkedVersion,
  commandDigest,
  IdempotencyConflictError,
  type Snapshot,
  VersionConflictError,
  writeEntity,
} from '@commerceworker/events';
import { type PaymentService, ReconciliationRequiredError } from '@commerceworker/payment';
import { signatureFields, type WebhookVerifier } from '@commerceworker/security';
import {
  CapacityError,
  CommerceError,
  type Context,
  checkAbort,
  context,
  fields,
  id,
  identifier,
  integer,
  requireValid,
} from '@commerceworker/util';

/** Largest notification body accepted, in bytes. */
export const maxDeliveryBytes = 1024;
type DeliveryState = 'pending' | 'done' | 'rejected' | 'parked';
const states: readonly string[] = ['pending', 'done', 'rejected', 'parked'];

/**
 * Reads at most `maxBytes` from a request body. A declared `Content-Length` above the cap is
 * refused before reading. An undeclared or understated body is counted while streaming and
 * cancelled as soon as it passes the cap. Throws `CapacityError`, `CommerceError('invalid')` for
 * a malformed or mismatched length, and `AbortedError` when `signal` aborts.
 */
export async function readBounded(
  body: ReadableStream<Uint8Array> | null,
  contentLength: string | null,
  maxBytes: number,
  signal: AbortSignal,
  options: { readonly maxChunks?: number; readonly timeoutMs?: number } = {},
): Promise<Uint8Array> {
  checkAbort(signal);
  integer(maxBytes, 0);
  const maxChunks = integer(options.maxChunks ?? 65536);
  const timeout = AbortSignal.timeout(integer(options.timeoutMs ?? 15000, 1, 2147483647));
  const active = AbortSignal.any([signal, timeout]);
  let declared: number | null = null;
  if (contentLength !== null) {
    requireValid(/^[0-9]{1,15}$/.test(contentLength));
    declared = Number(contentLength);
    if (declared > maxBytes) {
      void body?.cancel().catch(() => undefined);
      throw new CapacityError();
    }
  }
  if (!body) {
    requireValid(declared === null || declared === 0);
    return new Uint8Array(0);
  }
  const reader = body.getReader();
  const stop = () => {
    reader.cancel().catch(() => undefined);
  };
  active.addEventListener('abort', stop, { once: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  let reads = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      checkAbort(signal);
      if (timeout.aborted) throw new CommerceError('timeout');
      if (done) break;
      if (++reads > maxChunks) {
        stop();
        throw new CapacityError();
      }
      if (!value.byteLength) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        stop();
        throw new CapacityError();
      }
      chunks.push(new Uint8Array(value));
    }
  } catch (error) {
    checkAbort(signal);
    if (error instanceof CommerceError) throw error;
    throw new CommerceError('invalid', { cause: error });
  } finally {
    active.removeEventListener('abort', stop);
    reader.releaseLock();
  }
  requireValid(declared === null || declared === total);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** An HTTP handler reads the body within the cap before it verifies and accepts it. */
export async function acceptRequest(
  store: CommerceStore,
  verifier: WebhookVerifier,
  input: Context,
  endpoint: string,
  account: string,
  request: Request,
  signal: AbortSignal,
): Promise<string> {
  const header = request.headers.get('commerce-signature');
  requireValid(header !== null);
  const raw = await readBounded(
    request.body,
    request.headers.get('content-length'),
    maxDeliveryBytes,
    signal,
  );
  return acceptDelivery(store, verifier, input, endpoint, account, raw, header, signal);
}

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
  if (raw.byteLength > maxDeliveryBytes) throw new CapacityError();
  const delivery = await verifier.verify(ctx, endpoint, raw, signatureFields(header), signal);
  const body = delivery.body;
  requireValid(body.length <= maxDeliveryBytes);
  let message: unknown;
  try {
    message = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch (error) {
    throw new CommerceError('invalid', { cause: error });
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
        states.includes(row.value.state as string),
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

/**
 * Settles one accepted delivery. A delivery for an approved authorization asks whether it
 * expired: an inconclusive answer throws `transient` and the delivery stays due. A contradicting
 * answer, or an attempt that needs merchant reconciliation, parks the delivery. A definitive
 * `invalid` (an unknown attempt, or one for another account) rejects it. Each final state clears
 * the due entry in the same commit.
 */
export async function processDelivery(
  store: CommerceStore,
  payments: PaymentService,
  input: Context,
  jobId: string,
  signal: AbortSignal,
): Promise<DeliveryState> {
  const ctx = context(input),
    key = { kind: 'financial_delivery', id: identifier(jobId) },
    row = await store.load(ctx, key, signal);
  checkedVersion(row, key);
  requireValid(row && row.value.tenant === ctx.tenant);
  const current = row.value.state;
  requireValid(typeof current === 'string' && states.includes(current));
  if (current !== 'pending') return current as DeliveryState;
  const attemptId = identifier(row.value.attemptId),
    account = identifier(row.value.account);
  let state: DeliveryState;
  try {
    const recorded = await payments.attempt(ctx, attemptId, signal);
    if (recorded?.kind === 'authorize' && recorded.status === 'succeeded') {
      const observed = await payments.observeExpiry(ctx, attemptId, signal, account);
      if (observed.status === 'inconclusive') throw new CommerceError('transient');
      state = observed.status === 'contradicted' ? 'parked' : 'done';
    } else {
      await payments.reconcile(ctx, attemptId, signal, account);
      state = 'done';
    }
  } catch (error) {
    checkAbort(signal);
    if (error instanceof ReconciliationRequiredError) state = 'parked';
    else if (error instanceof CommerceError && error.code === 'invalid') state = 'rejected';
    else throw error;
  }
  const { tenant, ...batch } = writeEntity(
    ctx,
    key,
    row.version,
    { ...row.value, state },
    `delivery.${state === 'done' ? 'processed' : state}`,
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
        digest: await commandDigest([jobId, state], signal),
        result: { jobId },
      },
      signal,
    );
  } catch (error) {
    const settled = await store.load(ctx, key, signal);
    if (!(error instanceof VersionConflictError) || settled?.value.state === 'pending') throw error;
    return settled?.value.state as DeliveryState;
  }
  return state;
}
