import {
  type CommerceStore,
  checkedVersion,
  type Mutation,
  writeEntity,
} from '@commerceworker/events';
import { type Context, checkAbort, identifier, requireValid } from '@commerceworker/util';
import { decodeAttempt } from './attempt.ts';
import { storedComponentCeiling } from './model.ts';
export async function authorizationStop(
  store: CommerceStore,
  ctx: Context,
  attemptId: string,
  signal: AbortSignal,
  paymentId?: string,
): Promise<Mutation | null> {
  const key = { kind: 'payment_attempt', id: identifier(attemptId) };
  const row = await store.load(ctx, key, signal);
  checkAbort(signal);
  checkedVersion(row, key);
  requireValid(row);
  const attempt = decodeAttempt(row.value, storedComponentCeiling);
  requireValid(
    attempt.lookup.tenant === ctx.tenant &&
      attempt.lookup.attemptId === attemptId &&
      attempt.lookup.kind === 'authorize' &&
      (paymentId === undefined || attempt.lookup.paymentId === paymentId),
  );
  if (
    attempt.stopped ||
    attempt.result.status === 'succeeded' ||
    attempt.result.status === 'failed'
  )
    return null;
  return writeEntity(
    ctx,
    key,
    row.version,
    { ...attempt, stopped: true, vaultId: null },
    'attempt.submission_stopped',
    {},
  );
}
