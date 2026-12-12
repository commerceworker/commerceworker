import { test } from 'node:test';
import { resolveVariants } from '@commerce-primitives/catalog';
import { MemoryCatalogReader, testCatalogReader } from '@commerce-primitives/catalog/testing';
import { TracedOperation } from '@commerce-primitives/util';
import { MemoryTraceSink } from '@commerce-primitives/util/testing';

test('memory and traced implementations pass the same contract', async () => {
  for (const wrapped of [false, true])
    await testCatalogReader((rows) => {
      const memory = new MemoryCatalogReader(rows);
      if (!wrapped) return memory;
      type Args = Parameters<typeof memory.variants>;
      const trace = new TracedOperation(
        { run: (args: Args, signal: AbortSignal) => memory.variants(args[0], args[1], signal) },
        new MemoryTraceSink(),
      );
      return { variants: (...args: Args) => trace.run(args, args[2]) };
    }, new AbortController().signal);
});

import assert from 'node:assert/strict';
import { type Context, id } from '@commerce-primitives/util';

test('bounded catalog construction, disposal and detached results', async () => {
  const ctx: Context = { tenant: id('a'), correlation: id('trace') };
  const row = {
    tenant: ctx.tenant,
    id: 'v',
    sku: 's',
    enabled: true,
    kind: 'digital' as const,
    taxClass: 'base',
    weightGrams: 0,
  };
  assert.throws(() => new MemoryCatalogReader([row, row]), TypeError);
  assert.throws(() => new MemoryCatalogReader([row, row], { records: 1 }), RangeError);
  assert.throws(() => new MemoryCatalogReader([{ ...row, id: '!' }]), TypeError);
  assert.throws(() => new MemoryCatalogReader([row], { bytes: 1 }), RangeError);
  assert.throws(
    () => new MemoryCatalogReader([row, { ...row, id: 'b' }], { tenantRecords: 1 }),
    RangeError,
  );
  const store = new MemoryCatalogReader([row]);
  const signal = new AbortController().signal;
  const [v] = await store.variants(ctx, ['v'], signal);
  Object.assign(v!, { sku: 'other' });
  assert.equal((await store.variants(ctx, ['v'], signal))[0]?.sku, 's');
  await store[Symbol.asyncDispose]();
  await assert.rejects(store.variants(ctx, ['v'], signal), { code: 'closed' });
});

const physical = {
  tenant: id<'tenant'>('shop'),
  id: 'book',
  sku: 'print',
  enabled: true,
  kind: 'physical' as const,
  taxClass: 'goods',
  weightGrams: 300,
};

test('resolution uses the requested IDs and the validated fulfillment kind', () => {
  const ids = ['book'];
  let kindReads = 0;
  const [resolved] = resolveVariants(
    [
      {
        ...physical,
        get kind(): 'physical' | 'digital' {
          ids[0] = 'changed';
          return ++kindReads === 1 ? 'physical' : 'digital';
        },
      },
    ],
    ids,
  );
  assert.deepEqual(resolved, physical);
  assert.equal(kindReads, 1);
});

test('catalog fixtures check for duplicates using the stored tenant and variant ID', () => {
  let reads = 0;
  assert.throws(
    () =>
      new MemoryCatalogReader([
        physical,
        {
          ...physical,
          get id() {
            return ++reads === 1 ? 'book' : 'other';
          },
        },
      ]),
    TypeError,
  );
});
