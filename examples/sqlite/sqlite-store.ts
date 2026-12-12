import { DatabaseSync } from 'node:sqlite';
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
} from '@commerceworker/events';
import {
  boundedList,
  CapacityError,
  type Clock,
  CommerceError,
  type Context,
  checkAbort,
  context,
  fields,
  identifier,
  integer,
  natural,
  requireValid,
} from '@commerceworker/util';
import { schema } from './schema.ts';
import { sqliteGuarded, sqliteTransaction } from './sqlite-errors.ts';
import {
  operationToken,
  storedEvent,
  storedReceipt,
  storedRowCeiling,
  storedSnapshot,
} from './stored-rows.ts';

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
  pageBytes: 16777216,
  replayMs: 604800000,
};
type Limits = typeof defaults;
const ceilings: Limits = {
  maxDatabasePages: 1073741823,
  commitBytes: 16777216,
  items: 1048576,
  depth: 64,
  snapshotBytes: 16777216,
  factBytes: 16777216,
  entities: 65536,
  facts: 65536,
  page: 10000,
  pageBytes: 67108864,
  replayMs: 31536000000,
};
function limits(input: Partial<Limits>): Limits {
  if (input === null || typeof input !== 'object') throw new TypeError('Invalid limits');
  for (const key of Reflect.ownKeys(input))
    if (typeof key !== 'string' || !Object.hasOwn(defaults, key))
      throw new TypeError('Unknown limit');
  const value = { ...defaults, ...input };
  for (const key of Object.keys(defaults) as (keyof Limits)[])
    integer(value[key], 1, ceilings[key]);
  if (value.snapshotBytes > value.commitBytes || value.factBytes > value.commitBytes)
    throw new RangeError('Snapshot and fact limits must not exceed the commit limit');
  return value;
}
const encoder = new TextEncoder();
function keyTuple(k: EntityKey): [string, string] {
  fields(k, ['kind', 'id']);
  return [identifier(k.kind), identifier(k.id)];
}
function operationKey(op: OperationKey): string {
  fields(op, ['namespace', 'target', 'key']);
  const [kind, id] = keyTuple(op.target);
  return operationToken({
    namespace: identifier(op.namespace),
    target: { kind, id },
    key: identifier(op.key) as OperationKey['key'],
  });
}
function record(v: unknown, depth: number): void {
  requireValid(v !== null && typeof v === 'object' && !Array.isArray(v));
  depthWithin(v, depth);
}
// Same count as the memory store: the value is depth 0 and every nested node adds one.
function depthWithin(value: unknown, max: number): void {
  const pending: [unknown, number][] = [[value, 0]];
  for (let next = pending.pop(); next; next = pending.pop()) {
    const [node, depth] = next;
    if (depth > max) throw new CapacityError();
    if (node !== null && typeof node === 'object')
      for (const child of Object.values(node)) pending.push([child, depth + 1]);
  }
}
function stored(v: unknown, limit: number): string {
  const json = JSON.stringify(v);
  if (json.length > limit || encoder.encode(json).byteLength > limit) throw new CapacityError();
  return json;
}
function json(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new CommerceError('invalid');
  }
}
function cursor(value: string | null | undefined, tenant: string, stream: string): unknown[] {
  if (value == null) return [];
  requireValid(typeof value === 'string' && value.length <= 1024);
  const tuple = json(value);
  requireValid(
    Array.isArray(tuple) && tuple[0] === tenant && tuple[1] === stream && tuple.length > 2,
  );
  return tuple.slice(2);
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
  #clock: Pick<Clock, 'now'> | null;
  #closed = false;
  /**
   * Opens `file`. Validity windows, due deadlines and receipt expiry use SQLite's wall clock by
   * default. Pass a clock only when every connection to the file shares it, as in tests.
   */
  constructor(file: string, options: Partial<Limits> = {}, clock?: Pick<Clock, 'now'>) {
    if (clock !== undefined && typeof clock?.now !== 'function')
      throw new TypeError('Invalid clock');
    this.#clock = clock ?? null;
    this.#limits = limits(options);
    this.#db = sqliteGuarded(() => new DatabaseSync(file));
    try {
      sqliteGuarded(() => this.#db.exec('PRAGMA busy_timeout=0; PRAGMA synchronous=FULL;'));
      sqliteTransaction(this.#db, () => {
        const cap = this.#db
          .prepare(`PRAGMA max_page_count=${this.#limits.maxDatabasePages}`)
          .get();
        if (natural(cap?.max_page_count) > this.#limits.maxDatabasePages) throw new CapacityError();
        this.#db.exec(schema);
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
    if (this.#clock) return natural(this.#clock.now());
    return natural(
      this.#db.prepare("SELECT CAST(ROUND(unixepoch('subsec') * 1000) AS INTEGER) AS ms").get()?.ms,
    );
  }
  #receipt(tenant: string, op: string, now: number): CommitReceipt | null {
    const r = this.#db
      .prepare(
        'SELECT CASE WHEN octet_length(receipt)<=? THEN receipt END AS receipt FROM commerce_receipts WHERE tenant=? AND operation=? AND expires>?',
      )
      .get(storedRowCeiling, tenant, op, now);
    return r ? storedReceipt(r.receipt, op) : null;
  }
  async load(input: Context, key: EntityKey, s: AbortSignal): Promise<Snapshot | null> {
    return sqliteGuarded(() => {
      const { tenant } = this.#ctx(input, s);
      const [kind, id] = keyTuple(key);
      const r = this.#db
        .prepare(
          'SELECT version,CASE WHEN octet_length(snapshot)<=? THEN snapshot END AS snapshot FROM commerce_entities WHERE tenant=? AND kind=? AND id=?',
        )
        .get(storedRowCeiling, tenant, kind, id);
      return r ? storedSnapshot(r.snapshot, kind, id, r.version) : null;
    });
  }
  async receipt(input: Context, op: OperationKey, s: AbortSignal): Promise<CommitReceipt | null> {
    return sqliteGuarded(() =>
      this.#receipt(this.#ctx(input, s).tenant, operationKey(op), this.#now()),
    );
  }
  async read(
    input: Context,
    after: string | null,
    limit: number,
    s: AbortSignal,
  ): Promise<EventPage> {
    return sqliteGuarded(() => {
      const { tenant } = this.#ctx(input, s);
      natural(limit, 1, this.#limits.page);
      const pos = cursor(after, tenant, '');
      requireValid(pos.length === (after === null ? 0 : 1));
      const anchor = after === null ? 0 : natural(pos[0], 1);
      const rows = this.#db
        .prepare(
          'SELECT sequence,octet_length(event) AS bytes,CASE WHEN octet_length(event)<=? THEN event END AS event FROM commerce_events WHERE tenant=? AND sequence>=? ORDER BY sequence LIMIT ?',
        )
        .iterate(
          Math.min(this.#limits.pageBytes, storedRowCeiling),
          tenant,
          anchor,
          limit + (anchor ? 2 : 1),
        );
      const items: DomainEvent[] = [];
      let bytes = 0,
        more = false,
        found = !anchor;
      for (const row of rows) {
        if (!found) {
          requireValid(row.sequence === anchor);
          found = true;
          continue;
        }
        if (items.length === limit) {
          more = true;
          break;
        }
        const size = natural(row.bytes, 0, storedRowCeiling);
        if (bytes + size > this.#limits.pageBytes) {
          if (!items.length) throw new CapacityError();
          more = true;
          break;
        }
        bytes += size;
        items.push(storedEvent(row.event, tenant, row.sequence));
      }
      requireValid(found);
      const checkpoint = items.length
        ? JSON.stringify([tenant, '', items[items.length - 1]!.sequence])
        : after;
      return { items, checkpoint, next: more ? checkpoint : null };
    });
  }
  async due(input: Context, query: DueQuery, s: AbortSignal): Promise<Page<EntityKey>> {
    return sqliteGuarded(() => {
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
    return sqliteGuarded(() => {
      const ctx = this.#ctx(input, s),
        l = this.#limits;
      const change = json(
        // Depth applies to each stored value, as in the memory store; the change envelope adds 3.
        encodeCanonicalJson(value, { bytes: l.commitBytes, items: l.items, depth: l.depth + 3 }),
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
      record(change.result, l.depth);
      const op = operationKey(change.operation);
      requireValid(typeof change.digest === 'string' && /^[a-f0-9]{64}$/.test(change.digest));
      return sqliteTransaction(this.#db, () => {
        const now = this.#now(),
          prior = this.#receipt(ctx.tenant, op, now);
        if (prior) {
          if (prior.digest !== change.digest) throw new IdempotencyConflictError();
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
          .run(ctx.tenant, op, natural(now + l.replayMs), stored(receipt, storedRowCeiling));
        checkAbort(s);
        validAt(change, this.#now());
        return receipt;
      });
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
      record(w.value, l.depth);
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
      record(fact.payload, l.depth);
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
      this.#closed = true;
      sqliteGuarded(() => this.#db.close());
    }
    if (s) checkAbort(s);
  }
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}
