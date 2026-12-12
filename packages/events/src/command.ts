import {
  type Context,
  checkAbort,
  context,
  fields,
  type Id,
  identifier,
  natural,
  requireValid,
} from '@commerceworker/util';
import { IdempotencyConflictError } from './idempotency-conflict-error.ts';
import type {
  ChangeSet,
  CommerceStore,
  CommitReceipt,
  EntityKey,
  Json,
  JsonObject,
  Snapshot,
} from './index.ts';
import { commandDigest } from './json.ts';
import { VersionConflictError } from './version-conflict-error.ts';

export interface Command {
  readonly ctx: Context;
  readonly key: Id<'command'>;
  readonly expected: number;
}
export function checkedCommand(c: Command): Command {
  fields(c, ['ctx', 'key', 'expected']);
  fields(c.ctx, ['tenant', 'correlation']);
  return {
    ctx: Object.freeze(context(c.ctx)),
    key: identifier(c.key) as Command['key'],
    expected: natural(c.expected),
  };
}
export type Mutation = Omit<ChangeSet, 'operation' | 'digest' | 'result'> & {
  readonly tenant: Id<'tenant'>;
};
export function writeEntity(
  ctx: Context,
  key: EntityKey,
  expected: number,
  value: JsonObject,
  type: string,
  payload: JsonObject,
): Mutation {
  return {
    tenant: ctx.tenant,
    guards: [{ key, expected }],
    writes: [{ key, schemaVersion: 1, value }],
    facts: [{ key, type, schemaVersion: 1, payload }],
    due: [],
  };
}
export function mergeMutations(ctx: Context, parts: readonly Mutation[], limit = 512): Mutation {
  natural(limit, 1);
  requireValid(parts.length > 0 && parts.length <= limit);
  const keys = new Set<string>();
  let from = 0,
    until = Number.POSITIVE_INFINITY,
    guards = 0,
    facts = 0,
    due = 0,
    writes = 0;
  for (const p of parts) {
    requireValid(p.tenant === ctx.tenant);
    if (p.validFrom !== undefined) from = Math.max(from, natural(p.validFrom));
    if (p.validUntil !== undefined) until = Math.min(until, natural(p.validUntil));
    guards += p.guards.length;
    facts += p.facts.length;
    due += p.due.length;
    writes += p.writes.length;
    requireValid(Math.max(guards, facts, due, writes) <= limit);
    for (const g of p.guards) {
      const k = JSON.stringify([g.key.kind, g.key.id]);
      requireValid(!keys.has(k));
      keys.add(k);
    }
  }
  requireValid(from < until);
  return {
    tenant: ctx.tenant,
    guards: parts.flatMap((p) => p.guards),
    writes: parts.flatMap((p) => p.writes),
    facts: parts.flatMap((p) => p.facts),
    due: parts.flatMap((p) => p.due),
    ...(from ? { validFrom: from } : {}),
    ...(Number.isFinite(until) ? { validUntil: until } : {}),
  };
}
export function checkedVersion(row: Snapshot | null, key: EntityKey, expected?: number): number {
  if (row) {
    requireValid(row.schemaVersion === 1 && row.key.kind === key.kind && row.key.id === key.id);
    natural(row.version, 1);
  }
  const version = row?.version ?? 0;
  if (expected !== undefined && version !== expected) throw new VersionConflictError();
  return version;
}
export interface Prepared<T extends JsonObject> {
  readonly change: Mutation;
  readonly result: T;
}
export async function runCommand<T extends JsonObject>(
  store: CommerceStore,
  command: Command,
  target: EntityKey,
  action: Json,
  prepare: (signal: AbortSignal) => Promise<Prepared<T>>,
  decode: (result: JsonObject) => T,
  signal: AbortSignal,
  namespace: string = target.kind,
  digestLimits?: { readonly items?: number; readonly bytes?: number },
): Promise<T> {
  checkAbort(signal);
  const { ctx, expected, key } = checkedCommand(command);
  fields(target, ['kind', 'id']);
  const operation = Object.freeze({
    namespace: identifier(namespace),
    target: Object.freeze({ kind: identifier(target.kind), id: identifier(target.id) }),
    key,
  });
  const digest = await commandDigest({ expected, action }, signal, digestLimits);
  function replay(receipt: CommitReceipt): T {
    requireValid(
      receipt.operation.namespace === operation.namespace &&
        receipt.operation.target.kind === operation.target.kind &&
        receipt.operation.target.id === operation.target.id &&
        receipt.operation.key === operation.key,
    );
    if (receipt.digest !== digest) throw new IdempotencyConflictError();
    return decode(receipt.result);
  }
  const prior = await store.receipt(ctx, operation, signal);
  checkAbort(signal);
  if (prior) return replay(prior);
  try {
    const { change, result } = await prepare(signal);
    checkAbort(signal);
    const { tenant, ...atomic } = change;
    requireValid(tenant === ctx.tenant);
    const receipt = await store.commit(ctx, { ...atomic, result, operation, digest }, signal);
    checkAbort(signal);
    return replay(receipt);
  } catch (error) {
    checkAbort(signal);
    const concurrent = await store.receipt(ctx, operation, signal);
    checkAbort(signal);
    if (concurrent) return replay(concurrent);
    throw error;
  }
}
