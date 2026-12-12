import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import {
  type ChangeSet,
  type CommerceStore,
  type CommitReceipt,
  type DomainEvent,
  type DueQuery,
  type EntityKey,
  type EventPage,
  type EventReader,
  encodeCanonicalJson,
  type Guard,
  IdempotencyConflictError,
  type OperationKey,
  type Page,
  type Snapshot,
  VersionConflictError,
} from '@commerce-primitives/events';
import {
  boundedList,
  CapacityError,
  CommerceError,
  type Context,
  checkAbort,
  context,
  fields,
  identifier,
  integer,
  natural,
  requireValid,
} from '@commerce-primitives/util';
import { schema } from './schema.ts';

const defaults = {
  maxDatabasePages: 262144,
  commitBytes: 1048576,
  items: 65536,
  depth: 12,
  snapshotBytes: 131072,
  factBytes: 8192,
  entities: 512,
  facts: 512,
  page: 200,
  replayMs: 604800000,
};
type Limits = typeof defaults;
function keyTuple(k: EntityKey): [string, string] {
  fields(k, ['kind', 'id']);
  return [identifier(k.kind), identifier(k.id)];
}
function operationKey(op: OperationKey): string {
  fields(op, ['namespace', 'target', 'key']);
  return JSON.stringify([identifier(op.namespace), ...keyTuple(op.target), identifier(op.key)]);
}
function record(v: unknown): void {
  requireValid(v !== null && typeof v === 'object' && !Array.isArray(v));
}
function stored(v: unknown, limit: number): string {
  const json = JSON.stringify(v);
  if (Buffer.byteLength(json) > limit) throw new CapacityError();
  return json;
}
function parse<T>(v: SQLOutputValue | undefined): T {
  requireValid(typeof v === 'string');
  return JSON.parse(v) as T;
}
function cursor(value: string | null | undefined, tenant: string, stream: string): unknown[] {
  if (value == null) return [];
  requireValid(typeof value === 'string' && value.length <= 1024);
  const tuple: unknown = JSON.parse(value);
  requireValid(
    Array.isArray(tuple) && tuple[0] === tenant && tuple[1] === stream && tuple.length > 2,
  );
  return tuple.slice(2);
}
function safe<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (error instanceof CommerceError) throw error;
    const code =
      error && typeof error === 'object' && 'errcode' in error && typeof error.errcode === 'number'
        ? error.errcode & 255
        : 0;
    throw new CommerceError(
      code === 5 || code === 6 ? 'transient' : code === 13 || code === 18 ? 'capacity' : 'invalid',
      { cause: error },
    );
  }
}
function validAt(change: ChangeSet, now: number): void {
  if (
    (change.validFrom !== undefined && now < natural(change.validFrom)) ||
    (change.validUntil !== undefined && now >= natural(change.validUntil))
  )
    throw new CommerceError('expired');
}
export class SqliteCommerceStore implements CommerceStore, EventReader {
  #db: DatabaseSync;
  #limits: Limits;
  #closed = false;
  constructor(file: string, limits: Partial<Limits> = {}) {
    this.#limits = { ...defaults, ...limits };
    for (const n of Object.values(this.#limits)) integer(n);
    this.#db = safe(() => new DatabaseSync(file));
    try {
      safe(() => {
        this.#db.exec('PRAGMA busy_timeout=0; PRAGMA synchronous=FULL; BEGIN IMMEDIATE;');
        const cap = this.#db
          .prepare(`PRAGMA max_page_count=${this.#limits.maxDatabasePages}`)
          .get();
        if (natural(cap?.max_page_count) > this.#limits.maxDatabasePages) throw new CapacityError();
        this.#db.exec(schema);
        this.#db.exec('COMMIT');
      });
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }
  #ctx(input: Context, s: AbortSignal): Context {
    checkAbort(s);
    if (this.#closed) throw new CommerceError('closed');
    return context(input);
  }
  #now(): number {
    return natural(
      this.#db.prepare("SELECT CAST(ROUND(unixepoch('subsec') * 1000) AS INTEGER) AS ms").get()?.ms,
    );
  }
  #receipt(tenant: string, op: string, now: number): CommitReceipt | null {
    const r = this.#db
      .prepare('SELECT receipt FROM commerce_receipts WHERE tenant=? AND operation=? AND expires>?')
      .get(tenant, op, now);
    return r ? parse<CommitReceipt>(r.receipt) : null;
  }
  async load(input: Context, key: EntityKey, s: AbortSignal): Promise<Snapshot | null> {
    return safe(() => {
      const { tenant } = this.#ctx(input, s);
      const r = this.#db
        .prepare('SELECT snapshot FROM commerce_entities WHERE tenant=? AND kind=? AND id=?')
        .get(tenant, ...keyTuple(key));
      return r ? parse<Snapshot>(r.snapshot) : null;
    });
  }
  async receipt(input: Context, op: OperationKey, s: AbortSignal): Promise<CommitReceipt | null> {
    return safe(() => this.#receipt(this.#ctx(input, s).tenant, operationKey(op), this.#now()));
  }
  async read(
    input: Context,
    after: string | null,
    limit: number,
    s: AbortSignal,
  ): Promise<EventPage> {
    return safe(() => {
      const { tenant } = this.#ctx(input, s);
      natural(limit, 1, this.#limits.page);
      const pos = cursor(after, tenant, '');
      requireValid(pos.length === (after === null ? 0 : 1));
      const anchor = after === null ? 0 : natural(pos[0], 1);
      const rows = this.#db
        .prepare(
          'SELECT sequence,event FROM commerce_events WHERE tenant=? AND sequence>=? ORDER BY sequence LIMIT ?',
        )
        .all(tenant, anchor, limit + (anchor ? 2 : 1));
      if (anchor) requireValid(rows.shift()?.sequence === anchor);
      const items = rows.slice(0, limit).map((r) => parse<DomainEvent>(r.event));
      const checkpoint = items.length
        ? JSON.stringify([tenant, '', items[items.length - 1]!.sequence])
        : after;
      return { items, checkpoint, next: rows.length > limit ? checkpoint : null };
    });
  }
  async due(input: Context, query: DueQuery, s: AbortSignal): Promise<Page<EntityKey>> {
    return safe(() => {
      const { tenant } = this.#ctx(input, s),
        queue = identifier(query.queue),
        limit = natural(query.limit ?? Math.min(50, this.#limits.page), 1, this.#limits.page),
        pos = cursor(query.after, tenant, queue);
      requireValid(pos.length === (query.after == null ? 0 : 3));
      const [at, kind, id] = pos.length
        ? ([natural(pos[0]), identifier(pos[1]), identifier(pos[2])] as const)
        : ([-1, '', ''] as const);
      const rows = this.#db
        .prepare(
          'SELECT due_at,kind,id FROM commerce_due WHERE tenant=? AND queue=? AND due_at<=? AND (due_at,kind,id)>(?,?,?) ORDER BY due_at,kind,id LIMIT ?',
        )
        .all(tenant, queue, this.#now(), at, kind, id, limit + 1);
      const tail = rows[limit - 1];
      return {
        items: rows
          .slice(0, limit)
          .map((r) => ({ kind: identifier(r.kind), id: identifier(r.id) })),
        next:
          rows.length > limit && tail
            ? JSON.stringify([tenant, queue, tail.due_at, tail.kind, tail.id])
            : null,
      };
    });
  }
  async commit(input: Context, value: ChangeSet, s: AbortSignal): Promise<CommitReceipt> {
    return safe(() => {
      const ctx = this.#ctx(input, s),
        l = this.#limits;
      const change = JSON.parse(
        encodeCanonicalJson(value, { bytes: l.commitBytes, items: l.items, depth: l.depth }),
      ) as ChangeSet;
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
      record(change.result);
      const op = operationKey(change.operation);
      requireValid(typeof change.digest === 'string' && /^[a-f0-9]{64}$/.test(change.digest));
      this.#db.exec('BEGIN IMMEDIATE');
      try {
        const now = this.#now(),
          prior = this.#receipt(ctx.tenant, op, now);
        if (prior) {
          if (prior.digest !== change.digest) throw new IdempotencyConflictError();
          this.#db.exec('COMMIT');
          return prior;
        }
        validAt(change, now);
        const receipt = this.#write(ctx, change, now);
        this.#db
          .prepare(
            'DELETE FROM commerce_receipts WHERE rowid IN (SELECT rowid FROM commerce_receipts WHERE tenant=? AND expires<=? ORDER BY expires LIMIT ?)',
          )
          .run(ctx.tenant, now, l.page);
        this.#db
          .prepare(
            'INSERT INTO commerce_receipts VALUES (?,?,?,?) ON CONFLICT(tenant,operation) DO UPDATE SET expires=excluded.expires, receipt=excluded.receipt',
          )
          .run(ctx.tenant, op, natural(now + l.replayMs), JSON.stringify(receipt));
        checkAbort(s);
        validAt(change, this.#now());
        this.#db.exec('COMMIT');
        return receipt;
      } catch (error) {
        if (this.#db.isTransaction) this.#db.exec('ROLLBACK');
        throw error;
      }
    });
  }
  #write(ctx: Context, c: ChangeSet, now: number): CommitReceipt {
    const { tenant } = ctx,
      l = this.#limits,
      guards = new Map<string, number>(),
      versions = new Map<string, number>(),
      revisions: Guard[] = [];
    const version = this.#db.prepare(
      'SELECT version FROM commerce_entities WHERE tenant=? AND kind=? AND id=?',
    );
    for (const g of boundedList(c.guards, l.entities)) {
      fields(g, ['key', 'expected']);
      const k = keyTuple(g.key),
        token = JSON.stringify(k);
      requireValid(!guards.has(token));
      const expected = natural(g.expected);
      if ((version.get(tenant, ...k)?.version ?? 0) !== expected) throw new VersionConflictError();
      guards.set(token, expected);
    }
    const save = this.#db.prepare(
      'INSERT INTO commerce_entities VALUES (?,?,?,?,?) ON CONFLICT(tenant,kind,id) DO UPDATE SET version=excluded.version,snapshot=excluded.snapshot',
    );
    for (const w of boundedList(c.writes, l.entities)) {
      fields(w, ['key', 'schemaVersion', 'value']);
      record(w.value);
      natural(w.schemaVersion, 1);
      const k = keyTuple(w.key),
        token = JSON.stringify(k),
        base = guards.get(token);
      requireValid(base !== undefined && !versions.has(token));
      const next = natural(base + 1);
      save.run(tenant, ...k, next, stored({ ...w, version: next }, l.snapshotBytes));
      versions.set(token, next);
      revisions.push({ key: w.key, expected: next });
    }
    requireValid(revisions.length);
    let seq = natural(
      this.#db
        .prepare('SELECT COALESCE(MAX(sequence),0) AS seq FROM commerce_events WHERE tenant=?')
        .get(tenant)?.seq,
    );
    const audited = new Set<string>(),
      eventIds: string[] = [];
    const append = this.#db.prepare('INSERT INTO commerce_events VALUES (?,?,?)');
    for (const fact of boundedList(c.facts, l.facts)) {
      fields(fact, ['key', 'schemaVersion', 'type', 'payload']);
      record(fact.payload);
      natural(fact.schemaVersion, 1);
      requireValid(typeof fact.type === 'string');
      identifier(fact.type.replaceAll('.', '_'));
      const token = JSON.stringify(keyTuple(fact.key)),
        v = versions.get(token);
      requireValid(v !== undefined);
      seq = natural(seq + 1);
      const eventId = `${tenant}:${seq}`;
      const event: DomainEvent = {
        ...fact,
        tenant,
        eventId,
        sequence: seq,
        version: v,
        ordinal: eventIds.length,
        occurredAt: now,
        correlation: ctx.correlation,
        operation: c.operation,
      };
      append.run(tenant, seq, stored(event, l.factBytes));
      audited.add(token);
      eventIds.push(eventId);
    }
    requireValid(audited.size === versions.size);
    const scheduled = new Set<string>();
    const remove = this.#db.prepare(
        'DELETE FROM commerce_due WHERE tenant=? AND queue=? AND kind=? AND id=?',
      ),
      schedule = this.#db.prepare(
        'INSERT INTO commerce_due VALUES (?,?,?,?,?) ON CONFLICT(tenant,queue,kind,id) DO UPDATE SET due_at=excluded.due_at',
      );
    for (const d of boundedList(c.due, l.entities)) {
      fields(d, ['key', 'queue', 'dueAt']);
      const k = keyTuple(d.key),
        queue = identifier(d.queue),
        token = JSON.stringify([queue, ...k]);
      requireValid(guards.has(JSON.stringify(k)) && !scheduled.has(token));
      scheduled.add(token);
      if (d.dueAt === null) remove.run(tenant, queue, ...k);
      else schedule.run(tenant, queue, ...k, natural(d.dueAt));
    }
    return { operation: c.operation, digest: c.digest, revisions, eventIds, result: c.result };
  }
  async close(s?: AbortSignal): Promise<void> {
    if (!this.#closed) {
      safe(() => this.#db.close());
      this.#closed = true;
    }
    if (s) checkAbort(s);
  }
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}
