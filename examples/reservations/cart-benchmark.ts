import assert from 'node:assert/strict';
import { getHeapStatistics } from 'node:v8';
import { type Cart, type CartCommand, CartService, prepareCart } from '@commerce-primitives/cart';
import { MemoryCommerceStore } from '@commerce-primitives/events/testing';
import { type Context, id } from '@commerce-primitives/util';
import { ManualClock } from '@commerce-primitives/util/testing';

const ctx: Context = { tenant: id('shop'), correlation: id('benchmark') };
const key = { kind: 'cart', id: 'basket' };
const signal = new AbortController().signal;
const warmup = 20;
const samples = 100;

function allocatedBytes(): number | null {
  const stats = getHeapStatistics();
  return 'total_allocated_bytes' in stats ? Number(stats.total_allocated_bytes) : null;
}

for (const lines of [1, 10, 100]) {
  for (const path of ['prepareCart', 'CartService.apply'] as const) {
    const clock = new ManualClock();
    const store = new MemoryCommerceStore(clock);
    const service = new CartService(store, { clock });
    try {
      await service.apply(
        { ctx, key: id('create'), expected: 0 },
        key.id,
        { kind: 'create', currency: 'USD' },
        signal,
      );
      let cart: Cart = await service.apply(
        { ctx, key: id('seed'), expected: 1 },
        key.id,
        {
          kind: 'edit',
          edits: Array.from({ length: lines }, () => ({
            kind: 'add',
            variantId: 'book',
            quantity: 1,
          })),
        },
        signal,
      );
      const lineId = cart.lines[lines - 1]!.id;
      const commands: CartCommand[] = [2, 1].map((quantity) => ({
        kind: 'edit',
        edits: [{ kind: 'set', lineId, quantity }],
      }));
      async function run(count: number): Promise<void> {
        for (let i = 0; i < count; i++) {
          const action = commands[i % 2]!;
          const expected = cart.version;
          if (path === 'prepareCart') {
            const row = { key, version: expected, schemaVersion: 1, value: cart };
            cart = prepareCart(ctx, key.id, expected, row, action, clock.now()).result;
          } else {
            cart = await service.apply(
              { ctx, key: id(`edit_${expected}`), expected },
              key.id,
              action,
              signal,
            );
          }
        }
      }
      await run(warmup);
      const before = allocatedBytes();
      const start = performance.now();
      await run(samples);
      const elapsed = performance.now() - start;
      const after = allocatedBytes();
      assert.equal(cart.version, 2 + warmup + samples);
      assert.equal(cart.lines.length, lines);
      assert.deepEqual(cart.lines[lines - 1], { id: lineId, variantId: 'book', quantity: 1 });
      console.log(
        JSON.stringify({
          lines,
          path,
          samples,
          msPerEdit: elapsed / samples,
          allocatedBytesPerEdit:
            before === null || after === null ? null : (after - before) / samples,
        }),
      );
    } finally {
      await service.close(signal);
      await store.close(signal);
      await clock.close(signal);
    }
  }
}
