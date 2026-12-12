import type { SQLOutputValue } from 'node:sqlite';
import type {
  CommitReceipt,
  DomainEvent,
  EntityKey,
  Guard,
  JsonObject,
  OperationKey,
  Snapshot,
} from '@commerceworker/events';
import { fields, identifier, isIdentifier, natural, requireValid } from '@commerceworker/util';

/**
 * Fixed ceiling for decoding a stored row, independent of the configurable admission limits, so
 * lowering a limit never makes existing rows unreadable. Rows above it are rejected as corrupt.
 */
export const storedRowCeiling = 16 * 1024 * 1024;

function parsed(text: SQLOutputValue | undefined): unknown {
  requireValid(typeof text === 'string' && text.length <= storedRowCeiling);
  try {
    return JSON.parse(text);
  } catch {
    requireValid(false);
  }
}
function object(value: unknown): JsonObject {
  requireValid(
    value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.getPrototypeOf(value) === Object.prototype,
  );
  return value as JsonObject;
}
function sameKey(value: unknown, kind: string, id: string): EntityKey {
  fields(value, ['kind', 'id']);
  requireValid(value.kind === kind && value.id === id);
  return { kind, id };
}
function anyKey(value: unknown): EntityKey {
  fields(value, ['kind', 'id']);
  return { kind: identifier(value.kind), id: identifier(value.id) };
}
function operation(value: unknown): OperationKey {
  fields(value, ['namespace', 'target', 'key']);
  return {
    namespace: identifier(value.namespace),
    target: anyKey(value.target),
    key: identifier(value.key) as OperationKey['key'],
  };
}
/** The tuple a receipt row is stored under, used to compare it against the requested operation. */
export function operationToken(op: OperationKey): string {
  return JSON.stringify([op.namespace, op.target.kind, op.target.id, op.key]);
}

/** Decodes a snapshot row and checks it belongs to the requested key and stored version. */
export function storedSnapshot(
  text: SQLOutputValue | undefined,
  kind: string,
  id: string,
  version: SQLOutputValue | undefined,
): Snapshot {
  const row = parsed(text);
  fields(row, ['key', 'schemaVersion', 'value', 'version']);
  const expected = natural(version, 1);
  requireValid(row.version === expected);
  return {
    key: sameKey(row.key, kind, id),
    schemaVersion: natural(row.schemaVersion, 1),
    value: object(row.value),
    version: expected,
  };
}

/** Decodes a receipt row and checks it records the requested operation. */
export function storedReceipt(text: SQLOutputValue | undefined, op: string): CommitReceipt {
  const row = parsed(text);
  fields(row, ['operation', 'digest', 'revisions', 'eventIds', 'result']);
  const recorded = operation(row.operation);
  requireValid(operationToken(recorded) === op);
  requireValid(typeof row.digest === 'string' && /^[a-f0-9]{64}$/.test(row.digest));
  requireValid(Array.isArray(row.revisions) && row.revisions.length > 0);
  requireValid(Array.isArray(row.eventIds));
  const revisions = row.revisions.map((revision: unknown): Guard => {
    fields(revision, ['key', 'expected']);
    return { key: anyKey(revision.key), expected: natural(revision.expected, 1) };
  });
  const eventIds = row.eventIds.map((eventId: unknown) => {
    requireValid(typeof eventId === 'string' && eventId.length <= 300);
    return eventId;
  });
  return {
    operation: recorded,
    digest: row.digest,
    revisions,
    eventIds,
    result: object(row.result),
  };
}

/** Decodes an event row and checks its tenant, sequence and event ID match the row it came from. */
export function storedEvent(
  text: SQLOutputValue | undefined,
  tenant: string,
  sequence: SQLOutputValue | undefined,
): DomainEvent {
  const row = parsed(text);
  fields(row, [
    'key',
    'type',
    'schemaVersion',
    'payload',
    'tenant',
    'eventId',
    'sequence',
    'version',
    'ordinal',
    'occurredAt',
    'correlation',
    'operation',
  ]);
  const seq = natural(sequence, 1);
  requireValid(row.tenant === tenant && row.sequence === seq && row.eventId === `${tenant}:${seq}`);
  requireValid(typeof row.type === 'string' && isIdentifier(row.type.replaceAll('.', '_')));
  return {
    key: anyKey(row.key),
    type: row.type,
    schemaVersion: natural(row.schemaVersion, 1),
    payload: object(row.payload),
    tenant: tenant as DomainEvent['tenant'],
    eventId: row.eventId,
    sequence: seq,
    version: natural(row.version, 1),
    ordinal: natural(row.ordinal),
    occurredAt: natural(row.occurredAt),
    correlation: identifier(row.correlation) as DomainEvent['correlation'],
    operation: operation(row.operation),
  };
}
