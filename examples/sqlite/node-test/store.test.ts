import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { type TestContext, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { CartService } from '@commerceworker/cart';
import type { ChangeSet } from '@commerceworker/events';
import { testCommerceStore, testEventReader } from '@commerceworker/events/testing';
import { type Context, id } from '@commerceworker/util';
import { ManualClock } from '@commerceworker/util/testing';
import { SqliteCommerceStore } from '../sqlite-store.ts';

const ctx: Context = { tenant: id('shop'), correlation: id('run') },
  s = new AbortController().signal;
async function database(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'commerce-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'commerce.sqlite');
}
function change(name: string, expected = 0): ChangeSet {
  const key = { kind: 'stock', id: name };
  return {
    operation: { namespace: 'edit', target: key, key: id(`edit_${expected}`) },
    digest: '0'.repeat(64),
    guards: [{ key, expected }],
    writes: [{ key, schemaVersion: 1, value: { units: 1 } }],
    facts: [{ key, schemaVersion: 1, type: 'stock.changed', payload: { units: 1 } }],
    due: [{ key, queue: 'work', dueAt: 0 }],
    result: { units: 1 },
  };
}
test('two independently opened connections satisfy store and event-reader contracts', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'commerce-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let opened = 0;
  await testCommerceStore(async (_signal, limits) => {
    const file = join(dir, `case-${++opened}.sqlite`);
    const clock = new ManualClock(Date.UTC(2026, 0, 1));
    const first = new SqliteCommerceStore(file, limits, clock);
    const second = new SqliteCommerceStore(file, limits, clock);
    return {
      first,
      second,
      reader: second,
      now: () => clock.now(),
      advance: (ms) => clock.advance(ms),
      advanceDuringCommit: (ms) => clock.advanceAfterNextRead(ms),
      close: async (signal) => {
        await first.close(signal);
        await second.close(signal);
      },
    };
  }, s);
  const file = await database(t);
  await using first = new SqliteCommerceStore(file);
  await first.commit(ctx, change('A'), s);
  await first.commit(ctx, change('B'), s);
  await testEventReader(first, ctx, s);
});
test('event reader resumes from a byte-limited page and refuses a single oversized event', async (t) => {
  const file = await database(t);
  await using writer = new SqliteCommerceStore(file);
  await writer.commit(ctx, change('A'), s);
  await writer.commit(ctx, change('B'), s);
  const db = new DatabaseSync(file);
  let bytes: number;
  try {
    const row = db.prepare('SELECT MAX(octet_length(event)) AS bytes FROM commerce_events').get();
    bytes = Number(row?.bytes);
  } finally {
    db.close();
  }
  await using reader = new SqliteCommerceStore(file, { pageBytes: bytes });
  const first = await reader.read(ctx, null, 10, s);
  assert.equal(first.items.length, 1);
  assert.ok(first.next);
  const second = await reader.read(ctx, first.next, 10, s);
  assert.equal(second.items.length, 1);
  assert.equal(second.next, null);
  assert.notEqual(first.items[0]?.eventId, second.items[0]?.eventId);
  await using small = new SqliteCommerceStore(file, { pageBytes: 1 });
  await assert.rejects(small.read(ctx, null, 10, s), { code: 'capacity' });
});
test('another process commits and exits before returning its receipt; replay recovers it', async (t) => {
  const file = await database(t),
    c = change('A');
  const child = spawnSync(
    process.execPath,
    [
      fileURLToPath(new URL('./commit-and-exit.ts', import.meta.url)),
      file,
      JSON.stringify(ctx),
      JSON.stringify(c),
    ],
    { encoding: 'utf8', timeout: 10000 },
  );
  assert.equal(child.status, 75, child.stderr);
  assert.equal(child.stdout, '');
  await using store = new SqliteCommerceStore(file);
  const saved = await store.receipt(ctx, c.operation, s);
  assert.ok(saved);
  assert.deepEqual(await store.commit(ctx, c, s), saved);
  assert.deepEqual(
    (await store.read(ctx, null, 10, s)).items.map((e) => e.eventId),
    saved.eventIds,
  );
  assert.equal((await store.load(ctx, c.operation.target, s))?.version, 1);
  assert.deepEqual((await store.due(ctx, { queue: 'work' }, s)).items, [c.operation.target]);
});
test('late validation rolls back all writes and indexes; stale read-only guards block the next writer', async (t) => {
  const file = await database(t);
  await using store = new SqliteCommerceStore(file);
  const a = change('A'),
    b = change('B');
  await assert.rejects(store.commit(ctx, { ...a, due: [...a.due, ...a.due] }, s), {
    code: 'invalid',
  });
  assert.equal(await store.load(ctx, a.operation.target, s), null);
  assert.equal(await store.receipt(ctx, a.operation, s), null);
  assert.equal((await store.read(ctx, null, 10, s)).items.length, 0);
  assert.equal((await store.due(ctx, { queue: 'work' }, s)).items.length, 0);
  await store.commit(ctx, a, s);
  await assert.rejects(store.commit(ctx, { ...b, guards: [...a.guards, ...b.guards] }, s), {
    code: 'conflict',
  });
  assert.equal(await store.load(ctx, b.operation.target, s), null);
  const blocker = new DatabaseSync(file);
  try {
    blocker.exec('BEGIN IMMEDIATE');
    await assert.rejects(store.commit(ctx, b, s), { code: 'transient' });
  } finally {
    blocker.close();
  }
  await store.commit(ctx, b, s);
});
test('expiry, abort, cursor scope and due pagination survive reopening', async (t) => {
  const file = await database(t);
  await using first = new SqliteCommerceStore(file);
  const a = change('A'),
    b = change('B');
  await assert.rejects(first.commit(ctx, { ...a, validUntil: Date.now() }, s), { code: 'expired' });
  await assert.rejects(first.commit(ctx, a, AbortSignal.abort()), { code: 'aborted' });
  await first.commit(ctx, a, s);
  await first.commit(ctx, b, s);
  const page = await first.due(ctx, { queue: 'work', limit: 1 }, s);
  assert.ok(page.next);
  assert.deepEqual(page.items, [a.operation.target]);
  await first.close();
  await using second = new SqliteCommerceStore(file);
  const other = { ...ctx, tenant: id<'tenant'>('other') };
  await assert.rejects(second.due(other, { queue: 'work', after: page.next }, s), {
    code: 'invalid',
  });
  assert.equal(await second.receipt(other, a.operation, s), null);
  assert.deepEqual((await second.due(ctx, { queue: 'work', after: page.next }, s)).items, [
    b.operation.target,
  ]);
  const update = change('A', 1);
  await second.commit(
    ctx,
    { ...update, due: [{ queue: 'work', key: a.operation.target, dueAt: null }] },
    s,
  );
  assert.deepEqual((await second.due(ctx, { queue: 'work' }, s)).items, [b.operation.target]);
});
test('cart lock and inventory hold persist together and replay on a new connection', async (t) => {
  const { reserveCart } = await import('../reserve-cart.ts');
  const file = await database(t),
    expected = { cart: 'locked', cartVersion: 3, stockHeld: 1, reservation: 'held' };
  assert.deepEqual(await reserveCart(file, s), expected);
  assert.deepEqual(await reserveCart(file, s), expected);
});
test('receipt expiry preserves the snapshot and audit history', async (t) => {
  const file = await database(t);
  await using store = new SqliteCommerceStore(file, { replayMs: 1 });
  const a = change('A'),
    committed = await store.commit(ctx, a, s);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(await store.receipt(ctx, a.operation, s), null);
  await assert.rejects(store.commit(ctx, a, s), { code: 'conflict' });
  assert.deepEqual(
    (await store.read(ctx, null, 10, s)).items.map((e) => e.eventId),
    committed.eventIds,
  );
});

test('a reopened cart expiry worker retries an interrupted page from its last completed cursor', async (t) => {
  const file = await database(t);
  let cursor: string | null;
  {
    await using store = new SqliteCommerceStore(file);
    await using carts = new CartService(store, { ttlMs: 1000 });
    let lastDeadline = 0;
    for (const cartId of ['a', 'b', 'c', 'd']) {
      const cart = await carts.apply(
        { ctx, key: id('create'), expected: 0 },
        cartId,
        { kind: 'create', currency: 'USD' },
        s,
      );
      lastDeadline = Math.max(lastDeadline, cart.expiresAt);
    }
    await delay(Math.max(0, lastDeadline - Date.now()) + 1);
    const first = await carts.expire(ctx, null, 1, s);
    assert.deepEqual(first.items, ['a']);
    assert.ok(first.next);
    cursor = first.next;
    const stop = new AbortController();
    await using worker = new CartService({
      due: store.due.bind(store),
      load: store.load.bind(store),
      receipt: store.receipt.bind(store),
      commit: async (input, change, signal) => {
        const receipt = await store.commit(input, change, signal);
        stop.abort();
        return receipt;
      },
    });
    await assert.rejects(worker.expire(ctx, cursor, 2, stop.signal), { code: 'aborted' });
  }

  await using reopened = new SqliteCommerceStore(file);
  await using worker = new CartService(reopened);
  assert.equal((await worker.load(ctx, 'b', s))?.status, 'expired');
  assert.equal((await worker.load(ctx, 'c', s))?.status, 'open');
  assert.deepEqual(await worker.expire(ctx, cursor, 2, s), {
    items: ['c', 'd'],
    failures: [],
    next: null,
  });
  assert.deepEqual(await worker.expire(ctx, null, 2, s), { items: [], failures: [], next: null });
  const audit = await reopened.read(ctx, null, 20, s);
  assert.deepEqual(
    audit.items.filter((event) => event.type === 'cart.expire').map((event) => event.key.id),
    ['a', 'b', 'c', 'd'],
  );
});

test('event reader rejects impossible checkpoints and resumes from the last committed event', async (t) => {
  await using store = new SqliteCommerceStore(await database(t));
  const seed = change('A');
  await store.commit(ctx, seed, s);
  const first = await store.read(ctx, null, 1, s);
  assert.ok(first.checkpoint);
  for (const sequence of [null, 0, 2, Number.MAX_SAFE_INTEGER]) {
    await assert.rejects(store.read(ctx, JSON.stringify([ctx.tenant, '', sequence]), 1, s), {
      code: 'invalid',
    });
  }
  const idle = await store.read(ctx, first.checkpoint, 1, s);
  assert.equal(idle.checkpoint, first.checkpoint);
  await store.commit(
    ctx,
    {
      ...seed,
      operation: { ...seed.operation, key: id('append') },
      guards: seed.guards.map((g) => ({ ...g, expected: 1 })),
    },
    s,
  );
  const next = await store.read(ctx, idle.checkpoint, 1, s);
  assert.deepEqual(
    next.items.map((e) => e.sequence),
    [2],
  );
});

test('corrupted snapshot, receipt and event rows are rejected as invalid instead of returned', async (t) => {
  const file = await database(t);
  await using store = new SqliteCommerceStore(file);
  const a = change('A');
  const receipt = await store.commit(ctx, a, s);
  const raw = new DatabaseSync(file);
  t.after(() => raw.close());
  const original = {
    snapshot: raw.prepare('SELECT snapshot FROM commerce_entities').get()?.snapshot,
    receipt: raw.prepare('SELECT receipt FROM commerce_receipts').get()?.receipt,
    event: raw.prepare('SELECT event FROM commerce_events').get()?.event,
  };
  assert.equal(typeof original.snapshot, 'string');
  // The stored JSON remains syntactically valid, with whitespace beyond the read ceiling.
  raw
    .prepare("UPDATE commerce_entities SET snapshot=snapshot || printf('%*s', 16777216, '')")
    .run();
  await assert.rejects(store.load(ctx, a.operation.target, s), { code: 'invalid' });
  const snapshot = JSON.parse(String(original.snapshot));
  for (const corrupt of [
    '{',
    '[]',
    JSON.stringify({ ...snapshot, key: { kind: 'stock', id: 'B' } }),
    JSON.stringify({ ...snapshot, version: 2 }),
    JSON.stringify({ ...snapshot, value: [1] }),
    JSON.stringify({ ...snapshot, extra: true }),
  ]) {
    raw.prepare('UPDATE commerce_entities SET snapshot=?').run(corrupt);
    await assert.rejects(store.load(ctx, a.operation.target, s), { code: 'invalid' });
  }
  raw.prepare('UPDATE commerce_entities SET snapshot=?, version=2').run(String(original.snapshot));
  await assert.rejects(store.load(ctx, a.operation.target, s), { code: 'invalid' });
  raw.prepare('UPDATE commerce_entities SET version=1').run();
  assert.equal((await store.load(ctx, a.operation.target, s))?.version, 1);

  const stored = JSON.parse(String(original.receipt));
  for (const corrupt of [
    JSON.stringify({ ...stored, operation: { ...stored.operation, key: 'other' } }),
    JSON.stringify({ ...stored, digest: 'x' }),
    JSON.stringify({ ...stored, revisions: [{ key: a.operation.target, expected: 0 }] }),
    JSON.stringify({ ...stored, eventIds: [1] }),
  ]) {
    raw.prepare('UPDATE commerce_receipts SET receipt=?').run(corrupt);
    await assert.rejects(store.receipt(ctx, a.operation, s), { code: 'invalid' });
    await assert.rejects(store.commit(ctx, a, s), { code: 'invalid' });
  }
  raw.prepare('UPDATE commerce_receipts SET receipt=?').run(String(original.receipt));
  assert.deepEqual(await store.receipt(ctx, a.operation, s), receipt);

  const event = JSON.parse(String(original.event));
  for (const corrupt of [
    JSON.stringify({ ...event, tenant: 'other' }),
    JSON.stringify({ ...event, sequence: 2 }),
    JSON.stringify({ ...event, eventId: 'shop:9' }),
    JSON.stringify({ ...event, payload: null }),
  ]) {
    raw.prepare('UPDATE commerce_events SET event=?').run(corrupt);
    await assert.rejects(store.read(ctx, null, 10, s), { code: 'invalid' });
  }
});
