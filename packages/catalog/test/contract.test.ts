import { test } from 'node:test';
import {
  resolveVariants,
  VariantNotFoundError,
  VariantUnavailableError,
  variant,
} from '@commerceworker/catalog';
import { MemoryCatalogReader, testCatalogReader } from '@commerceworker/catalog/testing';
import { TracedOperation } from '@commerceworker/util';
import { MemoryTraceSink } from '@commerceworker/util/testing';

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
import { CommerceError, type Context, id } from '@commerceworker/util';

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

test('variant rows are copied from plain data fields only', () => {
  const ids = ['book'];
  let kindReads = 0;
  const accessor = {
    ...physical,
    get kind(): 'physical' | 'digital' {
      kindReads++;
      return 'physical';
    },
  };
  assert.throws(() => resolveVariants([accessor], ids, 'shop'), { code: 'invalid' });
  assert.equal(kindReads, 0);
  assert.deepEqual(resolveVariants([physical], ids, 'shop'), [physical]);
});

test('variant rejects malformed rows with invalid, never TypeError or RangeError', () => {
  for (const patch of [
    { kind: 'service' },
    { kind: undefined },
    { weightGrams: -1 },
    { weightGrams: 1.5 },
    { enabled: 'yes' },
    { id: 'a/b' },
    { tenant: '' },
    { sku: 5 },
    { extra: 1 },
  ])
    assert.throws(
      () => variant({ ...physical, ...patch } as never),
      (e: unknown) => e instanceof CommerceError && e.code === 'invalid',
    );
  assert.throws(() => variant(null as never), { code: 'invalid' });
  assert.deepEqual(variant({ ...physical, weightGrams: 0 }), { ...physical, weightGrams: 0 });
});

test('resolveVariants distinguishes missing, disabled and malformed responses', () => {
  const book = physical;
  const off = { ...physical, id: 'off', enabled: false };
  const table: readonly [string, () => unknown, (e: unknown) => boolean][] = [
    [
      'missing',
      () => resolveVariants([book], ['book', 'gone', 'lost'], 'shop'),
      (e) =>
        e instanceof VariantNotFoundError &&
        e.code === 'invalid' &&
        e.variantIds.join() === 'gone,lost',
    ],
    [
      'disabled',
      () => resolveVariants([book, off], ['off', 'book'], 'shop'),
      (e) =>
        e instanceof VariantUnavailableError &&
        e.code === 'invalid' &&
        e.variantIds.join() === 'off',
    ],
    [
      'duplicate ids',
      () => resolveVariants([book], ['book', 'book'], 'shop'),
      (e) => plain(e, 'invalid'),
    ],
    [
      'duplicate rows',
      () => resolveVariants([book, book], ['book'], 'shop'),
      (e) => plain(e, 'invalid'),
    ],
    [
      'unrequested row',
      () => resolveVariants([book, off], ['book'], 'shop'),
      (e) => plain(e, 'invalid'),
    ],
    ['wrong tenant', () => resolveVariants([book], ['book'], 'other'), (e) => plain(e, 'invalid')],
    [
      'malformed row',
      () => resolveVariants([{ ...book, kind: 'x' } as never], ['book'], 'shop'),
      (e) => plain(e, 'invalid'),
    ],
    [
      'over limit',
      () =>
        resolveVariants(
          [],
          Array.from({ length: 101 }, (_, i) => `v${i}`),
          'shop',
        ),
      (e) => e instanceof CommerceError && e.code === 'capacity',
    ],
  ];
  for (const [name, call, matches] of table) assert.throws(call, matches, name);
  assert.equal(resolveVariants([book], ['book'], 'shop').length, 1);
  const hundred = Array.from({ length: 100 }, (_, i) => ({ ...book, id: `v${i}` }));
  assert.equal(
    resolveVariants(
      hundred,
      hundred.map((v) => v.id),
      'shop',
    ).length,
    100,
  );
});

function plain(e: unknown, code: string): boolean {
  return (
    e instanceof CommerceError &&
    e.code === code &&
    !(e instanceof VariantNotFoundError) &&
    !(e instanceof VariantUnavailableError)
  );
}

test('memory reader validates context and ids before reading rows', async () => {
  const reader = new MemoryCatalogReader([physical]);
  const s = new AbortController().signal;
  await assert.rejects(reader.variants(null as never, ['book'], s), { code: 'invalid' });
  await assert.rejects(reader.variants({ tenant: 'shop' } as never, ['book'], s), {
    code: 'invalid',
  });
  const controller = new AbortController();
  const pending = reader.variants(
    { tenant: physical.tenant, correlation: id('c') },
    ['book'],
    controller.signal,
  );
  controller.abort();
  await assert.rejects(pending, { code: 'aborted' });
  await reader.close();
  await assert.rejects(reader.variants(null as never, ['book'], s), { code: 'invalid' });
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
