import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  type ChangeSet,
  type CommerceStore,
  commandDigest,
  type Json,
  mergeMutations,
  runCommand,
  TimedStore,
  writeEntity,
} from '@commerceworker/events';
import {
  MemoryCommerceStore,
  MemoryEventReader,
  testCommerceStore,
  testEventReader,
} from '@commerceworker/events/testing';
import { type Context, id } from '@commerceworker/util';
import { ManualClock } from '@commerceworker/util/testing';

const signal = new AbortController().signal;
const ctx: Context = { tenant: id('one'), correlation: id('corr') };
const key = { kind: 'cart', id: 'a' };
const change: ChangeSet = {
  operation: { namespace: 'edit', key: id('one'), target: key },
  digest: 'a'.repeat(64),
  writes: [{ key, schemaVersion: 1, value: { count: 1 } }],
  guards: [{ key, expected: 0 }],
  facts: [{ key, type: 'cart.created', schemaVersion: 1, payload: {} }],
  due: [{ key, queue: 'work', dueAt: 3 }],
  result: { count: 1 },
};
test('canonical command digest has fixed UTF-8 vectors and bounded inputs', async () => {
  assert.equal(
    await commandDigest({}, signal),
    '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
  );
  assert.equal(
    await commandDigest({ z: [true, null, 'á'], a: 2 }, signal),
    await commandDigest({ a: 2, z: [true, null, 'á'] }, signal),
  );
  for (const bad of [
    new Date(),
    2.5,
    1n,
    undefined,
    Object.defineProperty({}, 'bad', {
      get() {
        throw Error('secret');
      },
      enumerable: true,
    }),
  ])
    await assert.rejects(commandDigest(bad as Json, signal), { code: 'invalid' });
  for (const [value, limits] of [
    [{ a: { b: 3 } }, { depth: 1 }],
    [['áá'], { bytes: 5 }],
    ['long', { bytes: 2 }],
    [{ a: 1, b: 2 }, { items: 1 }],
    [[0, 1], { items: 1 }],
  ] as const)
    await assert.rejects(commandDigest(value, signal, limits), { code: 'capacity' });
});
test('in-flight commands retain their original tenant, target and replay key', async () => {
  await using store = new MemoryCommerceStore(new ManualClock());
  const input = { ctx: { ...ctx }, key: id<'command'>('create'), expected: 0 };
  const target = { ...key };
  const original = { namespace: key.kind, target: key, key: input.key };
  let preparations = 0;
  const prepare = async () => {
    preparations++;
    return {
      change: writeEntity(ctx, key, 0, { count: 1 }, 'cart.created', {}),
      result: { count: 1 },
    };
  };
  const pending = runCommand(store, input, target, { count: 1 }, prepare, (v) => v, signal);
  input.ctx.tenant = id('two');
  input.ctx.correlation = id('other');
  input.key = id('different');
  target.id = 'b';
  await pending;
  assert.deepEqual((await store.receipt(ctx, original, signal))?.result, { count: 1 });
  assert.equal(await store.load(input.ctx, key, signal), null);
  const page = await store.read(ctx, null, 10, signal);
  assert.equal(page.items[0]?.correlation, ctx.correlation);
  await runCommand(
    store,
    { ctx, key: original.key, expected: 0 },
    key,
    { count: 1 },
    prepare,
    (v) => v,
    signal,
  );
  assert.equal(preparations, 1);
});

test('abort during receipt lookup skips replay and preparation', async () => {
  await using store = new MemoryCommerceStore(new ManualClock());
  const c = { ctx, key: id<'command'>('create'), expected: 0 };
  const result = { count: 1 };
  const prepare = async () => ({
    change: writeEntity(ctx, key, 0, result, 'cart.created', {}),
    result,
  });
  await runCommand(store, c, key, result, prepare, (v) => v, signal);
  for (const replay of [true, false]) {
    const controller = new AbortController();
    const adapter: CommerceStore = {
      load: store.load.bind(store),
      due: store.due.bind(store),
      commit: store.commit.bind(store),
      receipt: async (...args) => {
        const prior = await store.receipt(...args);
        controller.abort();
        return prior;
      },
    };
    let calls = 0;
    await assert.rejects(
      runCommand(
        adapter,
        { ...c, key: replay ? c.key : id('new') },
        key,
        result,
        async () => {
          calls++;
          return prepare();
        },
        (v) => {
          calls++;
          return v;
        },
        controller.signal,
      ),
      { code: 'aborted' },
    );
    assert.equal(calls, 0);
  }
});
test('atomic store contract and detached audit pages', async () => {
  const store = new MemoryCommerceStore(new ManualClock());
  const reader = new MemoryEventReader(store);
  await testCommerceStore(async () => ({ first: store, second: store, reader }), signal);
  const shop: Context = { tenant: id('shop'), correlation: id('test') };
  await testEventReader(reader, shop, signal);
  const page = await reader.read(shop, null, 1, signal);
  const first = page.items[0]!;
  Object.assign(first.payload, { quantity: 100 });
  assert.equal((await reader.read(shop, null, 1, signal)).items[0]?.payload.quantity, 1);
  for (const token of [page.next, 'bad', 'x'.repeat(1025), '[]'])
    await assert.rejects(reader.read(ctx, token, 1, signal));
  await store[Symbol.asyncDispose]();
  await assert.rejects(store.load(ctx, key, signal), { code: 'closed' });
});
test('failed local decisions leave state, receipts, due markers and events intact', async () => {
  const store = new MemoryCommerceStore(new ManualClock(), { entities: 2 });
  const invalid: Partial<ChangeSet>[] = [
    { digest: 'bad' },
    { digest: [change.digest] as unknown as string },
    { validFrom: 1 },
    { validUntil: 0 },
    { guards: [] },
    { writes: [] },
    { facts: [] },
    { guards: [...change.guards, ...change.guards] },
    { writes: [...change.writes, ...change.writes] },
    { facts: [{ ...change.facts[0]!, key: { kind: 'other', id: 'b' } }] },
    { due: [...change.due, ...change.due] },
    { due: [{ key: { kind: 'x', id: 'b' }, queue: 'work', dueAt: null }] },
    { guards: Array(3).fill(change.guards[0]) },
    {
      writes: [...change.writes, { ...change.writes[0]!, key: { kind: 'x', id: 'b' } }],
      guards: [...change.guards, { key: { kind: 'x', id: 'b' }, expected: 0 }],
    },
  ];
  for (const patch of invalid)
    await assert.rejects(store.commit(ctx, { ...change, ...patch }, signal));
  for (const limits of [
    { factBytes: 1 },
    { snapshotBytes: 1 },
    { tenantRecords: 1 },
    { records: 1 },
    { bytes: 10 },
  ]) {
    const limited = new MemoryCommerceStore(new ManualClock(), limits);
    await assert.rejects(limited.commit(ctx, change, signal), { code: 'capacity' });
    assert.equal(await limited.load(ctx, key, signal), null);
  }
  assert.equal(await store.receipt(ctx, change.operation, signal), null);
  assert.deepEqual((await store.read(ctx, null, 10, signal)).items, []);
  await assert.rejects(store.commit(ctx, change, AbortSignal.abort()), { code: 'aborted' });
});
test('merged validity windows reject malformed bounds even when another mutation masks them', () => {
  const part = writeEntity(ctx, key, 0, {}, 'cart.created', {});
  const other = {
    ...writeEntity(ctx, { kind: 'stock', id: 'b' }, 0, {}, 'stock.created', {}),
    validFrom: 10,
    validUntil: 20,
  };
  for (const bound of [-1, 0.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, null, '12']) {
    for (const field of ['validFrom', 'validUntil']) {
      assert.throws(() => mergeMutations(ctx, [other, { ...part, [field]: bound }]), {
        code: 'invalid',
      });
    }
  }
  assert.throws(() => mergeMutations(ctx, [other, { ...part, validFrom: 20 }]), {
    code: 'invalid',
  });
  const merged = mergeMutations(ctx, [other, { ...part, validFrom: 12, validUntil: 22 }]);
  assert.equal(merged.validFrom, 12);
  assert.equal(merged.validUntil, 20);
});

test('expiry during commit preparation publishes no part of the transaction', async () => {
  let reads = 0;
  const clock = new ManualClock();
  const store = new MemoryCommerceStore({
    now: () => (++reads === 1 ? 9 : 10),
    sleep: clock.sleep.bind(clock),
  });
  await assert.rejects(store.commit(ctx, { ...change, validUntil: 10 }, signal), {
    code: 'expired',
  });
  assert.equal(await store.load(ctx, key, signal), null);
  assert.equal(await store.receipt(ctx, change.operation, signal), null);
  assert.deepEqual((await store.read(ctx, null, 10, signal)).items, []);
  assert.deepEqual((await store.due(ctx, { queue: 'work' }, signal)).items, []);
  assert.deepEqual(
    (await store.commit(ctx, { ...change, validFrom: 10, validUntil: 11 }, signal)).result,
    change.result,
  );
  await store.close();
});
test('expiry, replay before version checks and bounded due paging', async () => {
  const clock = new ManualClock();
  const store = new MemoryCommerceStore(clock, { replayMs: 5 });
  const b = { kind: 'cart', id: 'b' };
  const second: ChangeSet = {
    ...change,
    operation: { ...change.operation, target: b },
    guards: [{ key: b, expected: 0 }],
    facts: [{ ...change.facts[0]!, key: b }],
    writes: [{ ...change.writes[0]!, key: b }],
    due: [{ queue: 'work', key: b, dueAt: 3 }],
  };
  await store.commit(ctx, { ...change, validUntil: 1 }, signal);
  await store.commit(ctx, second, signal);
  clock.advance(3);
  assert.deepEqual(
    (await store.commit(ctx, { ...change, validUntil: 1 }, signal)).result,
    change.result,
  );
  assert.equal((await store.due(ctx, { queue: 'unused' }, signal)).items.length, 0);
  const first = await store.due(ctx, { queue: 'work', limit: 1 }, signal);
  assert.ok(first.next);
  assert.deepEqual(first.items, [key]);
  assert.deepEqual((await store.due(ctx, { queue: 'work', after: first.next }, signal)).items, [b]);
  await assert.rejects(store.due(ctx, { queue: 'wrong', after: first.next }, signal));
  await assert.rejects(store.due(ctx, { queue: 'work', after: '["one","work",5]' }, signal));
  for (const offset of [
    null,
    '',
    'skip',
    '0000000000000003',
    '0000000000000003["cart"]',
    '9999999999999999["cart","a"]',
    '0000000000000003["cart","a","extra"]',
    '0000000000000003["cart", "a"]',
    '0000000000000003["cart","a/b"]',
  ]) {
    const after = JSON.stringify([ctx.tenant, 'work', offset]);
    await assert.rejects(store.due(ctx, { queue: 'work', after }, signal), { code: 'invalid' });
  }
  clock.advance(2);
  assert.equal(await store.receipt(ctx, change.operation, signal), null);
  await assert.rejects(store.commit(ctx, change, signal), { code: 'conflict' });
  await store.commit(
    ctx,
    { ...change, guards: [{ key, expected: 1 }], due: [{ queue: 'work', key, dueAt: null }] },
    signal,
  );
  assert.deepEqual((await store.due(ctx, { queue: 'work' }, signal)).items, [b]);
  assert.equal((await store.load(ctx, key, signal))?.version, 2);
});
test('reject undeclared envelope fields and nonobject business payloads', async () => {
  const store = new MemoryCommerceStore(new ManualClock());
  for (const patch of [
    { result: null },
    { facts: false },
    { unexpected: 1 },
    { writes: [{ ...change.writes[0], headers: {} }] },
    { facts: [{ ...change.facts[0], type: 5 }] },
  ])
    await assert.rejects(store.commit(ctx, { ...change, ...patch } as ChangeSet, signal), {
      code: 'invalid',
    });
});

test('timed clients pass the store contract and redact adapter errors', async () => {
  const clock = new ManualClock();
  const store = new MemoryCommerceStore(clock);
  const first = new TimedStore(store, clock),
    second = new TimedStore(store, clock);
  await testCommerceStore(async () => ({ first, second, reader: store }), signal);
  await first[Symbol.asyncDispose]();
  await assert.rejects(first.load(ctx, key, signal), { code: 'closed' });
  const broken = new TimedStore(
    {
      load: async () => {
        throw Error('secret');
      },
      commit: store.commit.bind(store),
      receipt: store.receipt.bind(store),
      due: store.due.bind(store),
    },
    clock,
  );
  await assert.rejects(
    broken.load(ctx, key, signal),
    (e) => e instanceof Error && e.message === 'invalid' && !String(e.cause).includes('secret'),
  );
  await second.close();
  await broken.close();
});

test('event reader rejects impossible checkpoints and resumes from the last committed event', async () => {
  await using store = new MemoryCommerceStore(new ManualClock());
  const seed = change;
  const s = signal;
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

test('commit retains the tenant and correlation captured before reading the clock', async () => {
  const input = { ...ctx };
  const other = { ...ctx, tenant: id<'tenant'>('other') };
  const clock = new ManualClock();
  await using store = new MemoryCommerceStore({
    now: () => {
      input.tenant = other.tenant;
      input.correlation = id('later');
      return clock.now();
    },
    sleep: clock.sleep.bind(clock),
  });
  const receipt = await store.commit(input, change, signal);
  assert.equal((await store.load(ctx, key, signal))?.version, 1);
  assert.equal(await store.load(other, key, signal), null);
  assert.deepEqual(await store.receipt(ctx, change.operation, signal), receipt);
  const event = (await store.read(ctx, null, 1, signal)).items[0];
  assert.equal(event?.tenant, ctx.tenant);
  assert.equal(event.correlation, ctx.correlation);
  assert.deepEqual((await store.read(other, null, 1, signal)).items, []);
});

test('receipt expiry must fit in a safe integer before any state is published', async () => {
  const clock = new ManualClock(Number.MAX_SAFE_INTEGER - 1);
  await using store = new MemoryCommerceStore(clock, { replayMs: 2 });
  await assert.rejects(store.commit(ctx, change, signal), { code: 'invalid' });
  assert.equal(await store.load(ctx, key, signal), null);
  assert.equal(await store.receipt(ctx, change.operation, signal), null);
  assert.deepEqual((await store.read(ctx, null, 1, signal)).items, []);
  assert.deepEqual((await store.due(ctx, { queue: 'work' }, signal)).items, []);
});
