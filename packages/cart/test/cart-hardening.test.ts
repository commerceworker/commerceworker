import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type CartCommand, CartService, cartCommand, decideCart } from '@commerceworker/cart';
import type { Command, CommerceStore } from '@commerceworker/events';
import { MemoryCommerceStore } from '@commerceworker/events/testing';
import { AbortedError, CommerceError, type Context, id } from '@commerceworker/util';
import { ManualClock } from '@commerceworker/util/testing';

const ctx: Context = { tenant: id('shop'), correlation: id('test') },
  signal = new AbortController().signal;
const command = (key: string, expected: number): Command => ({ ctx, key: id(key), expected });
const create = { kind: 'create', currency: 'USD' } as const;
const add = (variantId = 'v', quantity = 1) => ({ kind: 'add' as const, variantId, quantity });
function edit(...edits: object[]): CartCommand {
  return { kind: 'edit', edits } as unknown as CartCommand;
}
function setup(options: ConstructorParameters<typeof CartService>[1] = {}) {
  const clock = new ManualClock();
  const store = new MemoryCommerceStore(clock);
  const service = new CartService(store, { clock, ttlMs: 10, ...options });
  const apply = (key: string, expected: number, action: CartCommand, cartId = 'cart') =>
    service.apply(command(key, expected), cartId, action, signal);
  return { clock, store, service, apply };
}
function wrap(store: MemoryCommerceStore, patch: Partial<CommerceStore>): CommerceStore {
  return {
    load: store.load.bind(store),
    receipt: store.receipt.bind(store),
    due: store.due.bind(store),
    commit: store.commit.bind(store),
    ...patch,
  };
}

test('one undecodable cart is reported, backed off and parked without blocking the sweep', async () => {
  const { clock, store, service } = setup({ expiryBackoffMs: 100, maxExpiryFailures: 2 });
  for (const cartId of ['a', 'bad', 'c'])
    await service.apply(command('create', 0), cartId, create, signal);
  const load = store.load.bind(store);
  store.load = async (scope, key, s) => {
    const row = await load(scope, key, s);
    return key.kind === 'cart' && key.id === 'bad' && row
      ? { ...row, value: { ...row.value, status: 'unknown' } }
      : row;
  };
  clock.advance(10);
  assert.deepEqual(await service.expire(ctx, null, 10, signal), {
    items: ['a', 'c'],
    failures: [{ id: 'bad', code: 'invalid' }],
    next: null,
  });
  assert.deepEqual(await service.expire(ctx, null, 10, signal), {
    items: [],
    failures: [],
    next: null,
  });
  const record = { kind: 'cart_expiry_failure', id: 'bad' };
  assert.equal((await store.load(ctx, record, signal))?.value.dueAt, clock.now() + 100);
  clock.advance(100);
  assert.deepEqual((await service.expire(ctx, null, 10, signal)).failures, [
    { id: 'bad', code: 'invalid' },
  ]);
  const parked = await store.load(ctx, record, signal);
  assert.deepEqual(parked?.value, {
    target: 'bad',
    failures: 2,
    code: 'invalid',
    parked: true,
    dueAt: null,
  });
  clock.advance(86_400_000);
  assert.deepEqual(await service.expire(ctx, null, 10, signal), {
    items: [],
    failures: [],
    next: null,
  });
  const types = (await store.read(ctx, null, 50, signal)).items.map((e) => e.type);
  assert.deepEqual(
    types.filter((t) => t.startsWith('cart.expiry_')),
    ['cart.expiry_deferred', 'cart.expiry_parked'],
  );
});

test('an unresolved expiry conflict is a per-item failure and the next cart still expires', async () => {
  const { clock, store, service } = setup();
  for (const cartId of ['a', 'b'])
    await service.apply(command('create', 0), cartId, create, signal);
  clock.advance(10);
  const worker = new CartService(
    wrap(store, {
      commit: async (scope, change, s) => {
        if (change.operation.target.id === 'a' && change.operation.namespace === 'cart_expiry')
          throw new CommerceError('conflict');
        return store.commit(scope, change, s);
      },
    }),
    { clock },
  );
  const page = await worker.expire(ctx, null, 10, signal);
  assert.deepEqual(page.items, ['b']);
  assert.deepEqual(page.failures, [{ id: 'a', code: 'conflict' }]);
  assert.equal((await service.load(ctx, 'a', signal))?.status, 'open');
});

test('cancellation rejects every operation and stops a sweep without deferring', async () => {
  const { clock, store, service, apply } = setup();
  const aborted = AbortSignal.abort();
  await assert.rejects(service.load(ctx, 'cart', aborted), { code: 'aborted' });
  await assert.rejects(service.apply(command('c', 0), 'cart', create, aborted), {
    code: 'aborted',
  });
  await assert.rejects(service.expire(ctx, null, 1, aborted), { code: 'aborted' });
  await apply('create', 0, create);
  clock.advance(10);
  const stop = new AbortController();
  const worker = new CartService(
    wrap(store, {
      commit: async (scope, change, s) => {
        stop.abort();
        return store.commit(scope, change, s);
      },
    }),
    { clock },
  );
  await assert.rejects(worker.expire(ctx, null, 1, stop.signal), { code: 'aborted' });
  assert.equal(await store.load(ctx, { kind: 'cart_expiry_failure', id: 'cart' }, signal), null);
  assert.equal((await service.load(ctx, 'cart', signal))?.status, 'open');
});

test('configured limits admit exactly their bound and the constructor rejects incoherent options', async () => {
  const { apply } = setup({ maxLines: 2, maxEdits: 2, maxQuantity: 5 });
  await apply('create', 0, create);
  await apply('two', 1, edit(add('a', 5), add('b', 1)));
  await assert.rejects(apply('third', 2, edit(add('c'))), { code: 'invalid' });
  await assert.rejects(apply('many', 2, edit(add(), add(), add())), { code: 'capacity' });
  await assert.rejects(apply('qty', 2, edit({ kind: 'set', lineId: '1', quantity: 6 })), {
    code: 'invalid',
  });
  const store = new MemoryCommerceStore(new ManualClock());
  for (const options of [
    { maxLines: 501 },
    { maxEdits: 501 },
    { maxQuantity: 1_000_001 },
    { maxLines: 0 },
    { ttlMs: 0 },
    { maxSweep: 1001 },
    { maxExpiryFailures: 0 },
    { expiryBackoffMs: 0 },
    { maxLine: 5 },
  ])
    assert.throws(() => new CartService(store, options as object), RangeError);
  assert.ok(new CartService(store, { maxLines: 500, maxEdits: 500, maxQuantity: 1_000_000 }));
  assert.throws(() => cartCommand(create, { maxLines: 501 }), RangeError);
});

test('an edit targets each existing line once and cannot set a line it adds', async () => {
  const { apply } = setup();
  await apply('create', 0, create);
  await apply('add', 1, edit(add()));
  for (const edits of [
    [
      { kind: 'set', lineId: '1', quantity: 2 },
      { kind: 'remove', lineId: '1' },
    ],
    [
      { kind: 'set', lineId: '1', quantity: 2 },
      { kind: 'set', lineId: '1', quantity: 3 },
    ],
    [add(), { kind: 'set', lineId: '2', quantity: 2 }],
    [add(), { kind: 'remove', lineId: '2' }],
  ])
    await assert.rejects(apply('bad', 2, edit(...edits)), { code: 'invalid' });
  assert.equal((await apply('ok', 2, edit({ kind: 'set', lineId: '1', quantity: 3 }))).version, 3);
});

test('malformed commands are invalid commerce errors, never type errors', () => {
  const getter = Object.defineProperty({}, 'kind', { enumerable: true, get: () => 'cancel' });
  for (const action of [
    null,
    undefined,
    'cancel',
    [],
    getter,
    { kind: 'unknown' },
    { kind: 'cancel', extra: true },
    { kind: 'edit', edits: null },
    { kind: 'edit', edits: [] },
    { kind: 'edit', edits: [null] },
    { kind: 'edit', edits: [{ kind: 'add', variantId: 'v', quantity: 0 }] },
    { kind: 'edit', edits: [{ kind: 'add', variantId: 'v', quantity: -1 }] },
    { kind: 'edit', edits: [{ kind: 'drop', lineId: '1' }] },
    { kind: 'lock', checkoutId: 'c', quotedVersion: 0 },
  ])
    assert.throws(
      () => cartCommand(action as unknown as CartCommand),
      (error) => error instanceof CommerceError && error.code === 'invalid',
    );
});

test('a locked cart refuses edits, cancel and expiry; an open cart refuses edits at expiry', async () => {
  const { apply, clock } = setup();
  await apply('create', 0, create);
  const open = await apply('add', 1, edit(add()));
  const locked = await apply('lock', 2, { kind: 'lock', checkoutId: 'co', quotedVersion: 2 });
  for (const action of [edit(add()), { kind: 'cancel' }, { kind: 'expire' }] as CartCommand[]) {
    await assert.rejects(apply('refused', 3, action), { code: 'invalid' });
    assert.throws(() => decideCart(locked, action, 20), { code: 'invalid' });
  }
  assert.throws(() => decideCart(open, edit(add()), open.expiresAt), { code: 'invalid' });
  assert.throws(() => decideCart(open, { kind: 'cancel' }, open.expiresAt), { code: 'invalid' });
  assert.equal(decideCart(open, edit(add()), open.expiresAt - 1).lines.length, 2);
  clock.advance(10);
  await assert.rejects(apply('late', 3, { kind: 'convert', checkoutId: 'co' }), {
    code: 'invalid',
  });
});

test('maxSweep bounds the page size with stable errors', async () => {
  const { clock, service } = setup({ maxSweep: 2 });
  for (const cartId of ['a', 'b', 'c'])
    await service.apply(command('create', 0), cartId, create, signal);
  clock.advance(10);
  for (const limit of [3, 0, 1.5, Number.NaN])
    await assert.rejects(service.expire(ctx, null, limit, signal), { code: 'invalid' });
  const page = await service.expire(ctx, null, 2, signal);
  assert.deepEqual(page.items, ['a', 'b']);
  assert.ok(page.next);
});

test('a convert or unlock prepared before expiry fails when committed at the deadline', async () => {
  for (const action of [
    { kind: 'convert', checkoutId: 'co' },
    { kind: 'unlock', checkoutId: 'co' },
  ] as const) {
    const { clock, store, apply } = setup();
    await apply('create', 0, create);
    await apply('add', 1, edit(add()));
    await apply('lock', 2, { kind: 'lock', checkoutId: 'co', quotedVersion: 2 });
    clock.advance(9);
    const late = new CartService(
      wrap(store, {
        commit: async (scope, change, s) => {
          clock.advance(1);
          return store.commit(scope, change, s);
        },
      }),
      { clock },
    );
    await assert.rejects(late.apply(command('late', 3), 'cart', action, signal), {
      code: 'expired',
    });
    assert.equal((await late.load(ctx, 'cart', signal))?.status, 'locked');
    const after = await apply('unlock', 3, { kind: 'unlock', checkoutId: 'co' });
    assert.equal(after.status, 'expired');
  }
});

test('lowering limits keeps stored carts readable and only constrains new edits', async () => {
  const { clock, store, apply } = setup({ maxLines: 3, maxQuantity: 50 });
  await apply('create', 0, create);
  await apply('fill', 1, edit(add('a', 50), add('b', 50), add('c', 50)));
  const strict = new CartService(store, { clock, maxLines: 1, maxQuantity: 5 });
  const strictApply = (key: string, expected: number, action: CartCommand) =>
    strict.apply(command(key, expected), 'cart', action, signal);
  assert.equal((await strict.load(ctx, 'cart', signal))?.lines.length, 3);
  await assert.rejects(strictApply('add', 2, edit(add())), { code: 'invalid' });
  await assert.rejects(strictApply('set', 2, edit({ kind: 'set', lineId: '1', quantity: 50 })), {
    code: 'invalid',
  });
  const shrunk = await strictApply('remove', 2, edit({ kind: 'remove', lineId: '1' }));
  assert.equal(shrunk.lines.length, 2);
  const locked = await strictApply('lock', 3, { kind: 'lock', checkoutId: 'co', quotedVersion: 3 });
  assert.equal(locked.status, 'locked');
});

test('a failed expiry that races a settling command does not requeue the cart', async () => {
  const { clock, store, service } = setup();
  await service.apply(command('create', 0), 'basket', create, signal);
  clock.advance(10);
  let once = true;
  const worker = new CartService(
    wrap(store, {
      commit: async (scope, change, active) => {
        if (once && change.operation?.namespace === 'cart_expiry') {
          once = false;
          // Another worker expires the cart first; this sweep's own commit then fails.
          await service.apply(command('manual', 1), 'basket', { kind: 'expire' }, active);
          throw new CommerceError('transient');
        }
        return store.commit(scope, change, active);
      },
    }),
    { clock },
  );
  assert.deepEqual((await worker.expire(ctx, null, 10, signal)).failures, [
    { id: 'basket', code: 'transient' },
  ]);
  assert.equal((await service.load(ctx, 'basket', signal))?.status, 'expired');
  clock.advance(100_000_000);
  assert.deepEqual((await store.due(ctx, { queue: 'cart_expiry' }, signal)).items, []);
});

test("an adapter's own cancellation fails one cart, not the whole sweep", async () => {
  const { clock, store, service } = setup();
  for (const cartId of ['a', 'stuck', 'c'])
    await service.apply(command(`create_${cartId}`, 0), cartId, create, signal);
  clock.advance(10);
  const worker = new CartService(
    wrap(store, {
      load: async (scope, key, s) => {
        if (key.kind === 'cart' && key.id === 'stuck') throw new AbortedError();
        return store.load(scope, key, s);
      },
    }),
    { clock },
  );
  const page = await worker.expire(ctx, null, 10, signal);
  assert.deepEqual(page.items, ['a', 'c']);
  assert.deepEqual(page.failures, [{ id: 'stuck', code: 'aborted' }]);
  await assert.rejects(worker.expire(ctx, null, 10, AbortSignal.abort()), { code: 'aborted' });
});
