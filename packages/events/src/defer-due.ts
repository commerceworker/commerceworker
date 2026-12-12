import {
  type Context,
  checkAbort,
  type ErrorCode,
  fields,
  id,
  natural,
  requireValid,
} from '@commerceworker/util';
import { checkedVersion, runCommand } from './command.ts';
import type { CommerceStore, EntityKey, JsonObject } from './index.ts';

/** One item a due-queue sweep could not process. The code never carries a message or secret. */
export interface DueFailure {
  readonly id: string;
  readonly code: ErrorCode;
}
export interface DueBackoff {
  readonly maxFailures: number;
  readonly backoffMs: number;
}
const maxDelayMs = 86_400_000;

/**
 * Records a failed sweep attempt for `target` and moves its due entry later, doubling the delay
 * on each failure up to one day. After `maxFailures` consecutive failures it removes the due entry
 * and marks the failure record `parked` for manual reconciliation. The record, its audit fact and
 * the due change commit together, guarded by the target's current version. `settled` returns true
 * only when the stored target is positively in a state the sweep no longer acts on; then a
 * concurrent command already finished it, and the due entry is removed instead of rescheduled. A
 * missing target is settled. A malformed one is not, so it still backs off and parks.
 */
export async function deferDue(
  store: CommerceStore,
  ctx: Context,
  target: EntityKey,
  queue: string,
  code: ErrorCode,
  now: number,
  policy: DueBackoff,
  settled: (value: unknown) => boolean,
  signal: AbortSignal,
): Promise<void> {
  checkAbort(signal);
  const key = { kind: `${target.kind}_expiry_failure`, id: target.id };
  const row = await store.load(ctx, key, signal);
  checkAbort(signal);
  const expected = checkedVersion(row, key);
  let prior = 0;
  if (row) {
    const value: unknown = row.value;
    fields(value, ['target', 'failures', 'code', 'parked', 'dueAt']);
    requireValid(value.target === target.id && typeof value.parked === 'boolean');
    // A parked item that is due again was rescheduled by a later command: start a new count.
    prior = value.parked ? 0 : Math.min(natural(value.failures, 1), policy.maxFailures - 1);
  }
  const current = await store.load(ctx, target, signal);
  checkAbort(signal);
  const version = current ? natural(current.version, 1) : 0;
  const live = current !== null && !settled(current.value);
  const failures = prior + 1,
    parked = live && failures >= policy.maxFailures;
  const dueAt =
    parked || !live
      ? null
      : natural(now + Math.min(policy.backoffMs * 2 ** (failures - 1), maxDelayMs));
  const result = { target: target.id, failures, code, parked, dueAt };
  await runCommand<JsonObject>(
    store,
    { ctx, key: id(`attempt_${expected}`), expected },
    key,
    { kind: 'defer', ...result },
    async () => ({
      result,
      change: {
        tenant: ctx.tenant,
        guards: [
          { key: target, expected: version },
          { key, expected },
        ],
        writes: [{ key, schemaVersion: 1, value: result }],
        facts: [
          {
            key,
            schemaVersion: 1,
            type: `${target.kind}.${parked ? 'expiry_parked' : 'expiry_deferred'}`,
            payload: result,
          },
        ],
        due: [{ queue, key: target, dueAt }],
      },
    }),
    (value) => value,
    signal,
    `${queue}_failure`,
  );
}
