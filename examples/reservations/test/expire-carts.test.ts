import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CartService } from '@commerce-primitives/cart';
import { MemoryCommerceStore } from '@commerce-primitives/events/testing';
import { type Context, id } from '@commerce-primitives/util';
import { ManualClock } from '@commerce-primitives/util/testing';
import { expireCarts } from '../expire-carts.ts';

test('a worker yields its cursor as more carts become due and drains them on its next run', async () => {
  await using clock = new ManualClock();
  await using store = new MemoryCommerceStore(clock);
  await using carts = new CartService(store, { clock, ttlMs: 10 });
  const ctx: Context = { tenant: id('merchant'), correlation: id('expiry') };
  const signal = new AbortController().signal;
  const create = (cartId: string) =>
    carts.apply(
      { ctx, expected: 0, key: id('create') },
      cartId,
      { kind: 'create', currency: 'USD' },
      signal,
    );
  for (const cartId of ['a', 'b', 'c']) await create(cartId);
  clock.advance(5);
  await create('d');
  clock.advance(5);
  const budget = { pageSize: 1, maxPages: 2 };
  const cursor = await expireCarts(carts, ctx, null, signal, budget);
  assert.ok(cursor);
  assert.equal((await carts.load(ctx, 'b', signal))?.status, 'expired');
  assert.equal((await carts.load(ctx, 'c', signal))?.status, 'open');
  assert.equal((await carts.load(ctx, 'd', signal))?.status, 'open');
  clock.advance(5);
  assert.equal(await expireCarts(carts, ctx, cursor, signal, budget), null);
  const audit = await store.read(ctx, null, 20, signal);
  assert.deepEqual(
    audit.items.filter((event) => event.type === 'cart.expire').map((event) => event.key.id),
    ['a', 'b', 'c', 'd'],
  );
  await assert.rejects(expireCarts(carts, ctx, null, AbortSignal.abort()), { code: 'aborted' });
  await assert.rejects(expireCarts(carts, ctx, null, signal, { maxPages: 0 }), RangeError);
});
