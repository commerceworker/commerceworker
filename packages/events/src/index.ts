import type { Context, Id } from '@commerceworker/util';

export { commandDigest, encodeCanonicalJson } from './json.ts';
export type Json = null | boolean | string | number | readonly Json[] | JsonObject;
export interface JsonObject {
  readonly [key: string]: Json;
}
export interface EntityKey {
  readonly kind: string;
  readonly id: string;
}
export interface OperationKey {
  readonly namespace: string;
  readonly target: EntityKey;
  readonly key: Id<'command'>;
}
export interface Guard {
  readonly key: EntityKey;
  readonly expected: number;
}
export interface Write {
  readonly key: EntityKey;
  readonly schemaVersion: number;
  readonly value: JsonObject;
}
export interface Snapshot extends Write {
  readonly version: number;
}
export interface DueEntry {
  readonly queue: string;
  readonly key: EntityKey;
  readonly dueAt: number | null;
}
export interface ProposedFact {
  readonly key: EntityKey;
  readonly type: string;
  readonly schemaVersion: number;
  readonly payload: JsonObject;
}
export interface DomainEvent extends ProposedFact {
  readonly tenant: Id<'tenant'>;
  readonly eventId: string;
  readonly sequence: number;
  readonly version: number;
  readonly ordinal: number;
  readonly occurredAt: number;
  readonly correlation: Id<'correlation'>;
  readonly operation: OperationKey;
}
export interface ChangeSet {
  readonly operation: OperationKey;
  readonly digest: string;
  readonly guards: readonly Guard[];
  readonly writes: readonly Write[];
  readonly due: readonly DueEntry[];
  readonly facts: readonly ProposedFact[];
  readonly result: JsonObject;
  readonly validFrom?: number;
  readonly validUntil?: number;
}
export interface CommitReceipt {
  readonly operation: OperationKey;
  readonly digest: string;
  readonly revisions: readonly Guard[];
  readonly eventIds: readonly string[];
  readonly result: JsonObject;
}
export interface Page<T> {
  readonly items: readonly T[];
  readonly next: string | null;
}
export interface DueQuery {
  readonly queue: string;
  readonly after?: string | null;
  readonly limit?: number;
}
export interface CommerceStore {
  load(ctx: Context, key: EntityKey, signal: AbortSignal): Promise<Snapshot | null>;
  receipt(ctx: Context, op: OperationKey, signal: AbortSignal): Promise<CommitReceipt | null>;
  due(ctx: Context, query: DueQuery, signal: AbortSignal): Promise<Page<EntityKey>>;
  commit(ctx: Context, change: ChangeSet, signal: AbortSignal): Promise<CommitReceipt>;
}
export interface EventPage extends Page<DomainEvent> {
  readonly checkpoint: string | null;
}
export interface EventReader {
  read(ctx: Context, after: string | null, limit: number, signal: AbortSignal): Promise<EventPage>;
}

export * from './command.ts';
export { type DueBackoff, type DueFailure, deferDue } from './defer-due.ts';
export { IdempotencyConflictError } from './idempotency-conflict-error.ts';
export { TimedEventReader } from './timed-event-reader.ts';
export { TimedStore } from './timed-store.ts';
export { VersionConflictError } from './version-conflict-error.ts';
