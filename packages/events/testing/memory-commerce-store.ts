import {
  CapacityError,
  type Clock,
  CommerceError,
  type Context,
  checkAbort,
  context,
  identifier,
  integer,
  natural,
} from '@commerceworker/util';
import { IdempotencyConflictError } from '../src/idempotency-conflict-error.ts';
import type {
  ChangeSet,
  CommerceStore,
  CommitReceipt,
  DomainEvent,
  DueEntry,
  DueQuery,
  EntityKey,
  EventPage,
  EventReader,
  OperationKey,
  Page,
  Snapshot,
} from '../src/index.ts';
import { canonical, checkDepth } from '../src/json.ts';
import { VersionConflictError } from '../src/version-conflict-error.ts';

export interface StoreLimits {
  readonly records?: number;
  readonly tenantRecords?: number;
  readonly bytes?: number;
  readonly commitBytes?: number;
  readonly snapshotBytes?: number;
  readonly factBytes?: number;
  readonly entities?: number;
  readonly facts?: number;
  readonly items?: number;
  readonly depth?: number;
  readonly page?: number;
  readonly replayMs?: number;
  /** Most expired receipts removed from other tenants when a global limit is reached. */
  readonly sweep?: number;
}
interface Stored<T> {
  readonly value: T;
  readonly bytes: number;
}
interface Partition {
  rows: Map<string, Stored<Snapshot>>;
  receipts: Map<string, Stored<CommitReceipt> & { expires: number }>;
  events: DomainEvent[];
  due: Map<string, Stored<DueEntry>>;
  scheduled: Map<string, DueEntry[]>;
  count: number;
}
const defaults = {
  records: 10000,
  tenantRecords: 2000,
  bytes: 32 * 1024 * 1024,
  commitBytes: 1048576,
  snapshotBytes: 131072,
  factBytes: 8192,
  entities: 512,
  facts: 512,
  // A commit can contain hundreds of individually guarded records and audit facts.
  items: 65536,
  // Applied to each write value, fact payload and the result, each counted from its own root.
  depth: 12,
  page: 200,
  replayMs: 604800000,
  sweep: 256,
};
const ceilings: { readonly [K in keyof typeof defaults]: number } = {
  records: 100_000_000,
  tenantRecords: 100_000_000,
  bytes: 2 ** 40,
  commitBytes: 64 * 1024 * 1024,
  snapshotBytes: 64 * 1024 * 1024,
  factBytes: 64 * 1024 * 1024,
  entities: 65536,
  facts: 65536,
  items: 4_194_304,
  depth: 64,
  page: 1000,
  replayMs: 366 * 86_400_000,
  sweep: 65536,
};
/** Envelope levels above a write value or fact payload: change, list, entry. */
const envelopeDepth = 3;
function limitsOf(input: StoreLimits): typeof defaults {
  if (input === null || typeof input !== 'object' || Array.isArray(input))
    throw new TypeError('Invalid limits');
  const limits: Record<string, number> = { ...defaults };
  for (const [key, value] of Object.entries(input)) {
    if (!Object.hasOwn(defaults, key)) throw new RangeError(`Unknown limit ${key}`);
    if (value !== undefined) limits[key] = value as number;
  }
  for (const key of Object.keys(defaults) as (keyof typeof defaults)[])
    integer(limits[key]!, 1, ceilings[key]);
  const l = limits as typeof defaults;
  if (
    l.tenantRecords > l.records ||
    l.commitBytes > l.bytes ||
    l.snapshotBytes > l.commitBytes ||
    l.factBytes > l.commitBytes ||
    l.entities > l.items ||
    l.facts > l.items
  )
    throw new RangeError('Incoherent limits');
  return l;
}
function keyOf(k: EntityKey): string {
  fields(k, ['kind', 'id']);
  return JSON.stringify([identifier(k.kind), identifier(k.id)]);
}
function opOf(op: OperationKey): string {
  fields(op, ['namespace', 'target', 'key']);
  return JSON.stringify([identifier(op.namespace), keyOf(op.target), identifier(op.key)]);
}
function size(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}
function validAt(change: ChangeSet, now: number): void {
  if (
    (change.validFrom !== undefined && now < natural(change.validFrom)) ||
    (change.validUntil !== undefined && now >= natural(change.validUntil))
  )
    throw new CommerceError('expired');
}
function stored<T>(value: T): Stored<T> {
  return { value, bytes: size(value) };
}
function fresh(): Partition {
  return {
    rows: new Map(),
    receipts: new Map(),
    events: [],
    due: new Map(),
    scheduled: new Map(),
    count: 0,
  };
}
function cursor(tenant: string, queue: string, offset: string | number): string {
  return JSON.stringify([tenant, queue, offset]);
}
function position(token: string | null | undefined, tenant: string, queue: string): unknown {
  if (token == null) return null;
  if (typeof token !== 'string' || token.length > 1024) throw new CommerceError('invalid');
  let v: unknown;
  try {
    v = JSON.parse(token);
  } catch {
    throw new CommerceError('invalid');
  }
  if (!Array.isArray(v) || v.length !== 3 || v[0] !== tenant || v[1] !== queue)
    throw new CommerceError('invalid');
  return v[2];
}
function duePosition(d: DueEntry): string {
  return String(d.dueAt).padStart(16, '0') + keyOf(d.key);
}
function dueOffset(token: string | null | undefined, tenant: string, queue: string): string | null {
  if (token == null) return null;
  const value = position(token, tenant, queue);
  if (typeof value === 'string') {
    try {
      const dueAt = natural(Number(value.slice(0, 16)));
      const key: unknown = JSON.parse(value.slice(16));
      if (
        Array.isArray(key) &&
        key.length === 2 &&
        value ===
          duePosition({ dueAt, key: { kind: identifier(key[0]), id: identifier(key[1]) }, queue })
      )
        return value;
    } catch {
      throw new CommerceError('invalid');
    }
  }
  throw new CommerceError('invalid');
}
function lowerBound(rows: readonly DueEntry[], target: string, skipEqual = false): number {
  let left = 0,
    right = rows.length;
  while (left < right) {
    const mid = Math.floor((left + right) / 2);
    const value = duePosition(rows[mid]!);
    if (value < target || (skipEqual && value === target)) left = mid + 1;
    else right = mid;
  }
  return left;
}
function fields(value: unknown, allowed: readonly string[]): void {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((k) => !allowed.includes(k))
  )
    throw new CommerceError('invalid');
}
function record(value: unknown): void {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new CommerceError('invalid');
}
export class MemoryCommerceStore implements CommerceStore, EventReader {
  #tenants = new Map<string, Partition>();
  #clock: Clock;
  #limits: typeof defaults;
  #count = 0;
  #bytes = 0;
  #closed = false;
  /**
   * Throws `TypeError` for a missing clock and `RangeError` for an unknown limit key, a limit
   * outside 1..ceiling, or an incoherent combination such as `tenantRecords > records` or
   * `snapshotBytes > commitBytes`.
   */
  constructor(clock: Clock, limits: StoreLimits = {}) {
    if (typeof clock?.now !== 'function') throw new TypeError('Invalid clock');
    this.#clock = clock;
    this.#limits = limitsOf(limits);
  }
  #context(input: Context, signal: AbortSignal): Context {
    checkAbort(signal);
    if (this.#closed) throw new CommerceError('closed');
    return context(input);
  }
  /** Yields once so an abort raised while the call is pending is honored before any effect. */
  async #wait(signal: AbortSignal): Promise<void> {
    await null;
    checkAbort(signal);
    if (this.#closed) throw new CommerceError('closed');
  }
  async load(input: Context, key: EntityKey, signal: AbortSignal): Promise<Snapshot | null> {
    const ctx = this.#context(input, signal);
    const k = keyOf(key);
    await this.#wait(signal);
    const p = this.#tenants.get(ctx.tenant);
    return structuredClone(p?.rows.get(k)?.value ?? null);
  }
  async receipt(
    input: Context,
    op: OperationKey,
    signal: AbortSignal,
  ): Promise<CommitReceipt | null> {
    const ctx = this.#context(input, signal);
    const k = opOf(op);
    await this.#wait(signal);
    const p = this.#tenants.get(ctx.tenant);
    const r = p?.receipts.get(k);
    const now = natural(this.#clock.now());
    return r && r.expires > now ? structuredClone(r.value) : null;
  }
  async read(
    input: Context,
    after: string | null,
    limit: number,
    signal: AbortSignal,
  ): Promise<EventPage> {
    const ctx = this.#context(input, signal);
    // A limit above the page maximum is a caller error, not a transient capacity refusal.
    natural(limit, 1, this.#limits.page);
    await this.#wait(signal);
    const p = this.#tenants.get(ctx.tenant);
    const start =
      after === null ? 0 : natural(position(after, ctx.tenant, ''), 1, p?.events.length ?? 0);
    const items = p?.events.slice(start, start + limit) ?? [];
    return {
      items: structuredClone(items),
      checkpoint: items.length ? cursor(ctx.tenant, '', start + items.length) : after,
      next: p && start + limit < p.events.length ? cursor(ctx.tenant, '', start + limit) : null,
    };
  }
  async due(input: Context, query: DueQuery, signal: AbortSignal): Promise<Page<EntityKey>> {
    const ctx = this.#context(input, signal);
    fields(query, ['queue', 'after', 'limit']);
    const queue = identifier(query.queue);
    const offset = dueOffset(query.after, ctx.tenant, queue);
    const limit = natural(query.limit ?? Math.min(50, this.#limits.page), 1, this.#limits.page);
    await this.#wait(signal);
    const p = this.#tenants.get(ctx.tenant);
    const now = natural(this.#clock.now());
    const rows = p?.scheduled.get(queue) ?? [];
    const start = offset ? lowerBound(rows, offset, true) : 0;
    const items: EntityKey[] = [];
    for (let i = start; i < rows.length && rows[i]!.dueAt! <= now; i++) {
      if (items.length === limit)
        return {
          items: structuredClone(items),
          next: cursor(ctx.tenant, queue, duePosition(rows[i - 1]!)),
        };
      items.push(rows[i]!.key);
    }
    return { items: structuredClone(items), next: null };
  }
  async commit(
    inputContext: Context,
    input: ChangeSet,
    signal: AbortSignal,
  ): Promise<CommitReceipt> {
    const ctx = this.#context(inputContext, signal);
    const l = this.#limits;
    // Detach the caller's object before waiting, so later mutation cannot change the commit.
    const change = JSON.parse(
      canonical(input, l.commitBytes, l.items, l.depth + envelopeDepth),
    ) as ChangeSet;
    await this.#wait(signal);
    const p = this.#tenants.get(ctx.tenant) ?? fresh();
    fields(change, [
      'operation',
      'digest',
      'guards',
      'writes',
      'due',
      'facts',
      'result',
      'validFrom',
      'validUntil',
    ]);
    for (const list of [change.guards, change.writes, change.due, change.facts])
      if (!Array.isArray(list)) throw new CommerceError('invalid');
    record(change.result);
    checkDepth(change.result, l.depth);
    const op = opOf(change.operation);
    if (typeof change.digest !== 'string' || !/^[a-f0-9]{64}$/.test(change.digest))
      throw new CommerceError('invalid');
    const now = natural(this.#clock.now());
    const prior = p.receipts.get(op);
    if (prior && prior.expires > now) {
      if (prior.value.digest !== change.digest) throw new IdempotencyConflictError();
      return structuredClone(prior.value);
    }
    validAt(change, now);
    if (
      change.guards.length > l.entities ||
      change.writes.length > l.entities ||
      change.facts.length > l.facts ||
      change.due.length > l.entities
    )
      throw new CapacityError();
    if (!change.writes.length || !change.facts.length) throw new CommerceError('invalid');
    const guards = new Map<string, number>();
    for (const g of change.guards) {
      fields(g, ['key', 'expected']);
      const k = keyOf(g.key);
      if (guards.has(k)) throw new CommerceError('invalid');
      if ((p.rows.get(k)?.value.version ?? 0) !== natural(g.expected))
        throw new VersionConflictError();
      guards.set(k, g.expected);
    }
    const writes = new Map<string, Stored<Snapshot>>();
    let count = 0,
      bytes = 0;
    for (const w of change.writes) {
      fields(w, ['key', 'value', 'schemaVersion']);
      record(w.value);
      checkDepth(w.value, l.depth);
      const k = keyOf(w.key);
      const version = guards.get(k);
      if (version === undefined || writes.has(k)) throw new CommerceError('invalid');
      natural(w.schemaVersion, 1);
      const row = stored({ ...w, version: version + 1 });
      if (row.bytes > l.snapshotBytes) throw new CapacityError();
      const old = p.rows.get(k);
      if (!old) count++;
      bytes += row.bytes - (old?.bytes ?? 0);
      writes.set(k, row);
    }
    const audited = new Set<string>();
    const events = change.facts.map((f, i) => {
      fields(f, ['key', 'type', 'payload', 'schemaVersion']);
      record(f.payload);
      checkDepth(f.payload, l.depth);
      const k = keyOf(f.key);
      const row = writes.get(k);
      if (!row) throw new CommerceError('invalid');
      if (typeof f.type !== 'string') throw new CommerceError('invalid');
      identifier(f.type.replaceAll('.', '_'));
      natural(f.schemaVersion, 1);
      audited.add(k);
      const sequence = p.events.length + i + 1;
      const event = {
        ...f,
        tenant: ctx.tenant,
        eventId: `${ctx.tenant}:${sequence}`,
        sequence,
        version: row.value.version,
        ordinal: i,
        occurredAt: now,
        correlation: ctx.correlation,
        operation: change.operation,
      };
      const n = size(event);
      if (n > l.factBytes) throw new CapacityError();
      count++;
      bytes += n;
      return event;
    });
    if (audited.size !== writes.size) throw new CommerceError('invalid');
    const due = new Map<string, Stored<DueEntry> | null>();
    for (const d of change.due) {
      fields(d, ['key', 'queue', 'dueAt']);
      const entity = keyOf(d.key);
      const k = JSON.stringify([identifier(d.queue), entity]);
      if (!guards.has(entity) || due.has(k)) throw new CommerceError('invalid');
      const old = p.due.get(k);
      if (old) {
        count--;
        bytes -= old.bytes;
      }
      if (d.dueAt === null) due.set(k, null);
      else {
        natural(d.dueAt);
        const entry = stored(d);
        count++;
        bytes += entry.bytes;
        due.set(k, entry);
      }
    }
    const receipt = stored({
      operation: change.operation,
      digest: change.digest,
      revisions: [...writes.values()].map(({ value }) => ({
        key: value.key,
        expected: value.version,
      })),
      eventIds: events.map((e) => e.eventId),
      result: change.result,
    });
    // Expired receipts can free capacity; live records and historical events are never evicted.
    const expired: string[] = [];
    for (const [key, r] of p.receipts) {
      if (r.expires <= now) {
        expired.push(key);
        bytes -= r.bytes;
        count--;
      }
    }
    count++;
    bytes += receipt.bytes;
    if (p.count + count > l.tenantRecords) throw new CapacityError();
    if (this.#count + count > l.records || this.#bytes + bytes > l.bytes) {
      this.#sweep(p, now);
      if (this.#count + count > l.records || this.#bytes + bytes > l.bytes)
        throw new CapacityError();
    }
    // No await between preconditions and publication. All objects above are detached wire values.
    if (change.validFrom !== undefined || change.validUntil !== undefined)
      validAt(change, natural(this.#clock.now()));
    const expires = natural(now + l.replayMs);
    checkAbort(signal);
    this.#tenants.set(ctx.tenant, p);
    for (const k of expired) p.receipts.delete(k);
    for (const [k, v] of writes) p.rows.set(k, v);
    for (const [k, v] of due) {
      const previous = p.due.get(k);
      if (previous) {
        const rows = p.scheduled.get(previous.value.queue)!;
        rows.splice(lowerBound(rows, duePosition(previous.value)), 1);
        if (!rows.length) p.scheduled.delete(previous.value.queue);
      }
      if (v) {
        const rows = p.scheduled.get(v.value.queue) ?? [];
        rows.splice(lowerBound(rows, duePosition(v.value)), 0, v.value);
        p.scheduled.set(v.value.queue, rows);
        p.due.set(k, v);
      } else p.due.delete(k);
    }
    for (const e of events) p.events.push(e);
    p.receipts.set(op, { ...receipt, expires });
    p.count += count;
    this.#count += count;
    this.#bytes += bytes;
    return structuredClone(receipt.value);
  }
  /**
   * Removes up to `limits.sweep` expired receipts from other tenants. Expired receipts are already
   * invisible, so removing them is safe even if the commit that triggered the sweep then fails.
   */
  #sweep(current: Partition, now: number): void {
    let budget = this.#limits.sweep;
    for (const p of this.#tenants.values()) {
      if (p === current) continue;
      for (const [key, r] of p.receipts) {
        if (budget <= 0) return;
        if (r.expires > now) continue;
        budget--;
        p.receipts.delete(key);
        p.count--;
        this.#count--;
        this.#bytes -= r.bytes;
      }
    }
  }
  async close(signal?: AbortSignal): Promise<void> {
    this.#closed = true;
    this.#tenants.clear();
    if (signal) checkAbort(signal);
  }
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}
