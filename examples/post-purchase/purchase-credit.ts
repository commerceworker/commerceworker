import {
  type CommerceStore,
  checkedVersion,
  commandDigest,
  encodeCanonicalJson,
  IdempotencyConflictError,
  runCommand,
  type Snapshot,
  writeEntity,
} from '@commerce-primitives/events';
import { decodeMoney, encodeMoney } from '@commerce-primitives/money';
import {
  type Context,
  checkAbort,
  context,
  fields,
  id,
  identifier,
  natural,
  requireValid,
} from '@commerce-primitives/util';

export type CreditRequest = Readonly<{
  account: string;
  purchaseOrder: string;
  revision: number;
  netDays: number;
  quoteDigest: string;
  currency: string;
  minor: string;
}>;
export type CreditDecision = Readonly<{
  digest: string;
  status: 'approved' | 'declined' | 'released';
}>;
export interface CreditAuthority {
  lookup(ctx: Context, requestId: string, signal: AbortSignal): Promise<CreditDecision | null>;
  reserve(
    ctx: Context,
    requestId: string,
    request: CreditRequest,
    signal: AbortSignal,
  ): Promise<CreditDecision>;
  release(
    ctx: Context,
    requestId: string,
    digest: string,
    signal: AbortSignal,
  ): Promise<CreditDecision>;
}

export function creditRequest(input: unknown): CreditRequest {
  fields(input, [
    'account',
    'purchaseOrder',
    'revision',
    'netDays',
    'quoteDigest',
    'currency',
    'minor',
  ]);
  const { currency, minor, quoteDigest } = input;
  requireValid(typeof currency === 'string' && typeof minor === 'string');
  const amount = decodeMoney({ currency, minor });
  requireValid(
    amount.minor > 0n && typeof quoteDigest === 'string' && /^[a-f0-9]{64}$/.test(quoteDigest),
  );
  return {
    account: identifier(input.account),
    purchaseOrder: identifier(input.purchaseOrder),
    revision: natural(input.revision, 1),
    netDays: natural(input.netDays, 1, 365),
    quoteDigest,
    ...encodeMoney(amount),
  };
}

export function creditRequestId(
  ctx: Context,
  account: string,
  purchaseOrder: string,
  signal: AbortSignal,
): Promise<string> {
  return commandDigest([ctx.tenant, identifier(account), identifier(purchaseOrder)], signal);
}

export async function requestCredit(
  store: CommerceStore,
  authority: CreditAuthority,
  scope: Context,
  input: CreditRequest,
  signal: AbortSignal,
): Promise<CreditDecision & Readonly<{ requestId: string }>> {
  checkAbort(signal);
  const ctx = Object.freeze(context(scope));
  const request = Object.freeze(creditRequest(input));
  const expectedTerms = encodeCanonicalJson(request);
  const requestId = await creditRequestId(ctx, request.account, request.purchaseOrder, signal);
  const digest = await commandDigest([ctx.tenant, requestId, request], signal);
  const target = { kind: 'credit_request', id: requestId };
  let prior = await store.load(ctx, target, signal);
  checkedVersion(prior, target);
  if (prior && prior.value.digest !== digest) throw new IdempotencyConflictError();
  if (!prior) {
    await runCommand(
      store,
      { ctx, key: id('request'), expected: 0 },
      target,
      request,
      async () => ({
        result: { digest },
        change: writeEntity(ctx, target, 0, { request, digest }, 'credit.requested', { requestId }),
      }),
      (value) => {
        requireValid(value.digest === digest);
        return { digest };
      },
      signal,
    );
    prior = await store.load(ctx, target, signal);
    checkedVersion(prior, target);
  }
  function verifyTerms(row: Snapshot | null): asserts row is Snapshot {
    requireValid(
      row &&
        row.value.digest === digest &&
        encodeCanonicalJson(row.value.request) === expectedTerms,
    );
  }
  verifyTerms(prior);
  if (prior.value.releaseStatus !== undefined)
    return cancelCredit(store, authority, ctx, requestId, signal);
  const { digest: decisionDigest, status } =
    (await authority.lookup(ctx, requestId, signal)) ??
    (await authority.reserve(ctx, requestId, request, signal));
  requireValid(
    decisionDigest === digest &&
      (status === 'approved' || status === 'declined' || status === 'released'),
  );
  const latest = await store.load(ctx, target, signal);
  checkedVersion(latest, target);
  verifyTerms(latest);
  if (latest.value.releaseStatus !== undefined)
    return cancelCredit(store, authority, ctx, requestId, signal);
  return { requestId, digest, status };
}

export async function cancelCredit(
  store: CommerceStore,
  authority: CreditAuthority,
  scope: Context,
  requestId: string,
  signal: AbortSignal,
): Promise<CreditDecision & Readonly<{ requestId: string }>> {
  checkAbort(signal);
  const ctx = Object.freeze(context(scope));
  const target = { kind: 'credit_request', id: identifier(requestId) };
  async function loadRequest(): Promise<{ row: Snapshot; digest: string }> {
    const row = await store.load(ctx, target, signal);
    checkedVersion(row, target);
    requireValid(row && row.value.placedOrder === undefined);
    const terms = creditRequest(row.value.request);
    requireValid(
      requestId === (await creditRequestId(ctx, terms.account, terms.purchaseOrder, signal)),
    );
    const digest = await commandDigest([ctx.tenant, requestId, terms], signal);
    requireValid(row.value.digest === digest);
    return { row, digest };
  }
  const { row, digest } = await loadRequest();
  if (row.value.releaseStatus === 'released' || row.value.releaseStatus === 'declined')
    return { requestId, digest, status: row.value.releaseStatus };
  requireValid(row.value.releaseStatus === undefined || row.value.releaseStatus === 'pending');

  async function record(
    previous: Snapshot,
    status: 'pending' | 'released' | 'declined',
  ): Promise<void> {
    const pending = status === 'pending';
    const step = pending ? 'request_release' : 'finish_release';
    await runCommand(
      store,
      { ctx, expected: previous.version, key: id(step) },
      target,
      { digest, status },
      async () => ({
        result: { status },
        change: {
          ...writeEntity(
            ctx,
            target,
            previous.version,
            { ...previous.value, releaseStatus: status },
            pending ? 'credit.release_requested' : 'credit.release_confirmed',
            { requestId, status },
          ),
          due: [{ queue: 'credit_release', key: target, dueAt: pending ? 0 : null }],
        },
      }),
      (value) => {
        requireValid(value.status === status);
        return { status };
      },
      signal,
    );
  }

  let pending = row;
  if (row.value.releaseStatus === undefined) {
    await record(row, 'pending');
    const { row: latest } = await loadRequest();
    requireValid(latest.value.digest === digest);
    if (latest.value.releaseStatus === 'released' || latest.value.releaseStatus === 'declined')
      return { requestId, digest, status: latest.value.releaseStatus };
    requireValid(latest.value.releaseStatus === 'pending');
    pending = latest;
  }
  const { digest: decisionDigest, status } = await authority.release(
    ctx,
    requestId,
    digest,
    signal,
  );
  requireValid(decisionDigest === digest && (status === 'released' || status === 'declined'));
  await record(pending, status);
  return { requestId, digest, status };
}
