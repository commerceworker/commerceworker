import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  type ChangeSet,
  type CommerceStore,
  commandDigest,
  type Json,
  mergeMutations,
  runCommand,
  TimedEventReader,
  TimedStore,
  VersionConflictError,
  writeEntity,
} from '@commerceworker/events';
import {
  MemoryCommerceStore,
  MemoryEventReader,
  type StoreFactory,
  testCommerceStore,
  testEventReader,
} from '@commerceworker/events/testing';
import { CapacityError, CommerceError, type Context, id } from '@commerceworker/util';
import { ManualClock } from '@commerceworker/util/testing';

const memoryFactory: StoreFactory = async (_signal, limits) => {
  const clock = new ManualClock();
  const store = new MemoryCommerceStore(clock, limits);
  return {
    first: store,
    second: store,
    reader: new MemoryEventReader(store),
    now: () => clock.now(),
    advance: (ms) => clock.advance(ms),
    advanceDuringCommit: (ms) => clock.advanceAfterNextRead(ms),
    close: (s) => store.close(s),
  };
};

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

test('abort after a durable commit rejects and replay returns the original result', async () => {
  await using store = new MemoryCommerceStore(new ManualClock());
  const controller = new AbortController();
  const commit = store.commit.bind(store);
  store.commit = async (...args) => {
    const receipt = await commit(...args);
    controller.abort();
    return receipt;
  };
  const c = { ctx, key: id<'command'>('create'), expected: 0 };
  const result = { count: 1 };
  let preparations = 0;
  const run = (s: AbortSignal) =>
    runCommand(
      store,
      c,
      key,
      result,
      async () => {
        preparations++;
        return { change: writeEntity(ctx, key, 0, result, 'cart.created', {}), result };
      },
      (value) => value,
      s,
    );
  await assert.rejects(run(controller.signal), { code: 'aborted' });
  assert.deepEqual(await run(signal), result);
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
  await testCommerceStore(memoryFactory, signal);
  const store = new MemoryCommerceStore(new ManualClock());
  const reader = new MemoryEventReader(store);
  const shop: Context = { tenant: id('shop'), correlation: id('test') };
  await store.commit(shop, { ...change, facts: [change.facts[0]!, change.facts[0]!] }, signal);
  await testEventReader(reader, shop, signal);
  const page = await reader.read(shop, null, 1, signal);
  for (const token of [page.next, 'bad', 'x'.repeat(1025), '[]'])
    await assert.rejects(reader.read(ctx, token, 1, signal), { code: 'invalid' });
  await store[Symbol.asyncDispose]();
  await assert.rejects(store.load(ctx, key, signal), { code: 'closed' });
});

test('the contract suite names the failed case', async () => {
  const lenient: StoreFactory = async (s, limits) => {
    const fixture = await memoryFactory(s, limits);
    const store = fixture.first;
    // A store whose load returns its internal object would fail the defensive-copy case.
    const shared = new Map<string, unknown>();
    const leaky = {
      load: store.load.bind(store),
      receipt: store.receipt.bind(store),
      due: store.due.bind(store),
      commit: store.commit.bind(store),
    };
    leaky.load = async (c, k, sig) => {
      const id = JSON.stringify([c.tenant, k]);
      if (!shared.has(id)) shared.set(id, await store.load(c, k, sig));
      return shared.get(id) as never;
    };
    return { ...fixture, first: leaky };
  };
  await assert.rejects(testCommerceStore(lenient, signal), /defensive copies/);
});

test('the memory store honors an abort raised while a call is pending', async () => {
  await using store = new MemoryCommerceStore(new ManualClock());
  const calls: ((s: AbortSignal) => Promise<unknown>)[] = [
    (s) => store.load(ctx, key, s),
    (s) => store.receipt(ctx, change.operation, s),
    (s) => store.due(ctx, { queue: 'work' }, s),
    (s) => store.read(ctx, null, 1, s),
    (s) => store.commit(ctx, change, s),
  ];
  for (const call of calls) {
    const controller = new AbortController();
    const pending = call(controller.signal);
    controller.abort();
    await assert.rejects(pending, { code: 'aborted' });
  }
  assert.equal(await store.receipt(ctx, change.operation, signal), null);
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
    { records: 1, tenantRecords: 1 },
    { bytes: 600, commitBytes: 600, snapshotBytes: 600, factBytes: 600 },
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
  await testCommerceStore(async (_s, limits) => {
    const clock = new ManualClock();
    const store = new MemoryCommerceStore(clock, limits);
    const first = new TimedStore(store, clock),
      second = new TimedStore(store, clock),
      reader = new TimedEventReader(store, clock);
    return {
      first,
      second,
      reader,
      now: () => clock.now(),
      advance: (ms) => clock.advance(ms),
      advanceDuringCommit: (ms) => clock.advanceAfterNextRead(ms),
      close: async (s) => {
        await Promise.all([first.close(s), second.close(s), reader.close(s), store.close(s)]);
      },
    };
  }, signal);
  const clock = new ManualClock();
  const store = new MemoryCommerceStore(clock);
  const secret = () => {
    throw Error('secret');
  };
  const broken = new TimedStore(
    { load: secret, commit: secret, receipt: secret, due: secret } as unknown as CommerceStore,
    clock,
  );
  const redacted = (code: string) => (e: unknown) =>
    e instanceof CommerceError &&
    e.code === code &&
    e.message === code &&
    !JSON.stringify([e.cause, String(e.cause)]).includes('secret');
  await assert.rejects(broken.load(ctx, key, signal), redacted('internal'));
  await assert.rejects(broken.receipt(ctx, change.operation, signal), redacted('internal'));
  await assert.rejects(broken.due(ctx, { queue: 'work' }, signal), redacted('internal'));
  // A commit that failed in an unknown way may have been applied: callers must reconcile.
  await assert.rejects(broken.commit(ctx, change, signal), redacted('timeout'));
  await broken.close();
  const classes = [new VersionConflictError(), new CapacityError(), new CommerceError('transient')];
  for (const error of classes) {
    const failing = new TimedStore(
      {
        load: store.load.bind(store),
        receipt: store.receipt.bind(store),
        due: store.due.bind(store),
        commit: async () => Promise.reject(error),
      },
      clock,
    );
    await assert.rejects(
      failing.commit(ctx, change, signal),
      (e: unknown) =>
        e instanceof error.constructor &&
        e instanceof CommerceError &&
        e.code === error.code &&
        e !== error,
    );
    await failing.close();
  }
  await store.close();
});

test('timed event reader bounds waits, redacts failures and closes', async () => {
  const clock = new ManualClock();
  await using store = new MemoryCommerceStore(clock);
  await store.commit(ctx, change, signal);
  await using reader = new TimedEventReader(store, clock, 50);
  assert.equal((await reader.read(ctx, null, 1, signal)).items.length, 1);
  await assert.rejects(reader.read(ctx, null, 1, AbortSignal.abort()), { code: 'aborted' });
  await assert.rejects(reader.read(ctx, 'forged', 1, signal), { code: 'invalid' });
  const broken = new TimedEventReader(
    {
      read: async () => {
        throw Error('secret');
      },
    },
    clock,
  );
  await assert.rejects(
    broken.read(ctx, null, 1, signal),
    (e) =>
      e instanceof CommerceError && e.code === 'internal' && !String(e.message).includes('secret'),
  );
  const stalled = new TimedEventReader({ read: () => new Promise(() => {}) }, clock, 50);
  const pending = stalled.read(ctx, null, 1, signal);
  await Promise.resolve();
  await Promise.resolve();
  clock.advance(50);
  await assert.rejects(pending, { code: 'timeout' });
  await stalled.close();
  await assert.rejects(stalled.read(ctx, null, 1, signal), { code: 'closed' });
  assert.throws(() => new TimedEventReader({} as never, clock), TypeError);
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

test('canonical JSON rejects prototype keys', async () => {
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    const value = JSON.parse(`{"a":{"${key}":{"x":1}}}`) as Json;
    await assert.rejects(commandDigest(value, signal), { code: 'invalid' });
    await using store = new MemoryCommerceStore(new ManualClock());
    await assert.rejects(
      store.commit(
        ctx,
        { ...change, writes: [{ ...change.writes[0]!, value: value as never }] },
        signal,
      ),
      { code: 'invalid' },
    );
  }
});

test('each write value and fact payload gets the full depth budget', async () => {
  const nest = (depth: number) => {
    let value: Record<string, unknown> = { leaf: 1 };
    for (let i = 1; i < depth; i++) value = { n: value };
    return value as never;
  };
  await using store = new MemoryCommerceStore(new ManualClock(), { depth: 4 });
  const deep = {
    ...change,
    writes: [{ ...change.writes[0]!, value: nest(4) }],
    facts: [{ ...change.facts[0]!, payload: nest(4) }],
    result: nest(4),
  };
  await store.commit(ctx, deep, signal);
  for (const patch of [
    { writes: [{ ...change.writes[0]!, value: nest(5) }] },
    { facts: [{ ...change.facts[0]!, payload: nest(5) }] },
    { result: nest(5) },
  ])
    await assert.rejects(
      store.commit(
        ctx,
        {
          ...deep,
          ...patch,
          operation: { ...change.operation, key: id('deeper') },
          guards: [{ key, expected: 1 }],
        },
        signal,
      ),
      { code: 'capacity' },
    );
});

test('runtime input errors are CommerceErrors with stable codes', async () => {
  await using store = new MemoryCommerceStore(new ManualClock(), { page: 5 });
  const bad = { kind: 'cart', id: 'a/b' };
  await assert.rejects(store.load(ctx, bad, signal), { code: 'invalid' });
  await assert.rejects(store.read(ctx, null, 6, signal), { code: 'invalid' });
  await assert.rejects(store.read(ctx, null, 0, signal), { code: 'invalid' });
  await assert.rejects(store.due(ctx, { queue: 'work', limit: 6 }, signal), { code: 'invalid' });
  await assert.rejects(store.due(ctx, { queue: 'a b' }, signal), { code: 'invalid' });
  await assert.rejects(store.load({ tenant: '' } as unknown as Context, key, signal), {
    code: 'invalid',
  });
  for (const patch of [
    { guards: [{ key, expected: -1 }] },
    { writes: [{ ...change.writes[0]!, schemaVersion: 0 }] },
    { facts: [{ ...change.facts[0]!, type: 'bad type' }] },
    { facts: [{ ...change.facts[0]!, schemaVersion: 1.5 }] },
    { due: [{ key, queue: 'work', dueAt: -1 }] },
    { validFrom: -1 },
    { validUntil: 0.5 },
    { operation: { ...change.operation, namespace: 'bad/ns' } },
  ])
    await assert.rejects(
      store.commit(ctx, { ...change, ...patch } as ChangeSet, signal),
      (e: unknown) => e instanceof CommerceError && e.code === 'invalid',
    );
});

test('store limits reject unknown keys, out-of-range values and incoherent combinations', () => {
  const clock = new ManualClock();
  for (const limits of [
    { unknown: 1 },
    { page: 0 },
    { page: 1001 },
    { depth: 65 },
    { records: 10, tenantRecords: 20 },
    { bytes: 100 },
    { snapshotBytes: 2 * 1048576 },
    { factBytes: 2 * 1048576 },
    { items: 100 },
    { facts: 70000, items: 65536 },
  ])
    assert.throws(() => new MemoryCommerceStore(clock, limits as never), RangeError);
  assert.throws(() => new MemoryCommerceStore(clock, null as never), TypeError);
  new MemoryCommerceStore(clock, { records: 10, tenantRecords: 10, page: 1000 });
});

test('a full store sweeps expired receipts from other tenants before refusing', async () => {
  const clock = new ManualClock();
  // A commit without a due entry stores 3 records: snapshot, event and receipt. With one, 4.
  await using store = new MemoryCommerceStore(clock, {
    records: 8,
    tenantRecords: 8,
    replayMs: 10,
    sweep: 1,
  });
  const others = [id<'tenant'>('t1'), id<'tenant'>('t2')].map((tenant) => ({ ...ctx, tenant }));
  await store.commit(others[0]!, { ...change, due: [] }, signal);
  await store.commit(others[1]!, { ...change, due: [] }, signal);
  await assert.rejects(store.commit(ctx, change, signal), { code: 'capacity' });
  clock.advance(10);
  // Each sweep removes at most one expired receipt: 6 - 1 + 4 > 8 still refuses.
  await assert.rejects(store.commit(ctx, change, signal), { code: 'capacity' });
  // The next sweep removes the other one: 5 - 1 + 4 = 8 fits.
  await store.commit(ctx, change, signal);
  assert.equal(await store.receipt(others[1]!, change.operation, signal), null);
  assert.ok(await store.load(others[0]!, key, signal));
  assert.equal(await store.receipt(others[0]!, change.operation, signal), null);
});

test('malformed command keys and targets refuse as invalid, not TypeError', async () => {
  const { checkedCommand } = await import('@commerceworker/events');
  const ctx = { tenant: 't', correlation: 'c' };
  for (const key of ['bad key', '', 'x'.repeat(129)])
    assert.throws(() => checkedCommand({ ctx, key, expected: 0 } as never), { code: 'invalid' });
});

test('deferDue backs an item off, doubles the delay, then parks it', async () => {
  const { deferDue, writeEntity } = await import('@commerceworker/events');
  const clock = new ManualClock();
  await using store = new MemoryCommerceStore(clock);
  const shop: Context = { tenant: id('shop'), correlation: id('test') };
  const target = { kind: 'job', id: 'j1' };
  const settled = (value: unknown) => (value as { state?: unknown }).state === 'done';
  await runCommand(
    store,
    { ctx: shop, key: id('save'), expected: 0 },
    target,
    { state: 'open' },
    async () => ({
      result: { state: 'open' },
      change: {
        ...writeEntity(shop, target, 0, { state: 'open' }, 'job.saved', {}),
        due: [{ queue: 'jobs', key: target, dueAt: 0 }],
      },
    }),
    (v) => v,
    signal,
  );
  const policy = { maxFailures: 3, backoffMs: 100 };
  const due = async () => (await store.due(shop, { queue: 'jobs' }, signal)).items;
  const defer = (now: number, s = signal) =>
    deferDue(store, shop, target, 'jobs', 'internal', now, policy, settled, s);
  await defer(0);
  clock.advance(99);
  assert.deepEqual(await due(), []);
  clock.advance(1);
  assert.deepEqual(await due(), [target]);
  await defer(100);
  clock.advance(199);
  assert.deepEqual(await due(), []);
  clock.advance(1);
  assert.deepEqual(await due(), [target]);
  await defer(300);
  clock.advance(86_400_000);
  assert.deepEqual(await due(), []);
  const record = await store.load(shop, { kind: 'job_expiry_failure', id: 'j1' }, signal);
  assert.equal((record?.value as { parked?: boolean } | undefined)?.parked, true);
  await assert.rejects(defer(0, AbortSignal.abort()), { code: 'aborted' });
});

test('deferDue drops the due entry when a concurrent command already settled the item', async () => {
  const { deferDue, writeEntity } = await import('@commerceworker/events');
  const clock = new ManualClock();
  await using store = new MemoryCommerceStore(clock);
  const shop: Context = { tenant: id('shop'), correlation: id('test') };
  const target = { kind: 'job', id: 'j2' };
  await runCommand(
    store,
    { ctx: shop, key: id('save'), expected: 0 },
    target,
    { state: 'done' },
    async () => ({
      result: { state: 'done' },
      change: {
        ...writeEntity(shop, target, 0, { state: 'done' }, 'job.saved', {}),
        due: [{ queue: 'jobs', key: target, dueAt: 0 }],
      },
    }),
    (v) => v,
    signal,
  );
  const settled = (value: unknown) => (value as { state?: unknown }).state === 'done';
  await deferDue(
    store,
    shop,
    target,
    'jobs',
    'transient',
    0,
    { maxFailures: 3, backoffMs: 100 },
    settled,
    signal,
  );
  clock.advance(86_400_000);
  assert.deepEqual((await store.due(shop, { queue: 'jobs' }, signal)).items, []);
});
