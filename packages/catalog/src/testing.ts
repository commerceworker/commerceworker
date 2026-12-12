export { MemoryCatalogReader } from '../testing/memory-catalog-reader.ts';

import { type Context, id } from '@commerceworker/util';
import { expectRefusal } from '@commerceworker/util/testing';
import {
  type CatalogReader,
  resolveVariants,
  type Variant,
  VariantNotFoundError,
  VariantUnavailableError,
} from './index.ts';

function check(ok: boolean, label: string): void {
  if (!ok) throw new Error(`Catalog contract case failed: ${label}`);
}
async function refuses(
  label: string,
  call: (signal: AbortSignal) => Promise<unknown>,
  signal: AbortSignal,
  code: 'invalid' | 'capacity' | 'aborted',
): Promise<void> {
  try {
    await expectRefusal(call, signal, code);
  } catch (error) {
    throw new Error(
      `Catalog contract case failed: ${label} (${error instanceof Error ? error.message : 'refusal'})`,
    );
  }
}
function only(rows: readonly Variant[], ...ids: string[]): readonly Variant[] {
  return rows.filter((r) => ids.includes(r.id));
}
/**
 * CatalogReader contract. `create` builds a fresh reader over `rows`; it must accept batches of
 * 100 IDs and refuse 101 with `capacity`. Cases: disabled, missing and digital/physical variants
 * are distinct; another tenant's rows look absent; duplicate and malformed input refuse with
 * `invalid`; pre-abort refuses with `aborted`; results are detached copies.
 */
export async function testCatalogReader(
  create: (rows: readonly Variant[]) => CatalogReader,
  signal: AbortSignal,
): Promise<void> {
  const ctx: Context = { tenant: id('shop'), correlation: id('test') };
  const base: Variant = {
    tenant: ctx.tenant,
    id: 'A',
    sku: 'S',
    enabled: true,
    kind: 'digital',
    taxClass: 'basic',
    weightGrams: 0,
  };
  const physical: Variant = { ...base, id: 'P', sku: 'P', kind: 'physical', weightGrams: 250 };
  const batch = Array.from({ length: 98 }, (_, i) => ({ ...base, id: `N${i}`, sku: `N${i}` }));
  const reader = create([
    base,
    { ...base, id: 'B', enabled: false },
    physical,
    { ...base, tenant: id('other'), id: 'X' },
    ...batch,
  ]);
  const rows = await reader.variants(ctx, ['A', 'B', 'P', 'missing'], signal);
  check(rows.length === 3, 'missing variants are omitted');
  check(
    rows.some((r) => r.id === 'B' && !r.enabled),
    'disabled variants are returned as disabled',
  );
  const p = rows.find((r) => r.id === 'P');
  check(p?.kind === 'physical' && p.weightGrams === 250, 'physical variant keeps kind and weight');
  check(rows.find((r) => r.id === 'A')?.kind === 'digital', 'digital variant keeps its kind');
  check(
    resolveVariants(only(rows, 'P', 'A'), ['P', 'A'], ctx.tenant)[0]?.id === 'P',
    'resolution order',
  );
  try {
    resolveVariants(only(rows, 'A', 'B'), ['A', 'B', 'missing'], ctx.tenant);
    check(false, 'missing variant fails resolution');
  } catch (error) {
    check(
      error instanceof VariantNotFoundError && error.variantIds.join() === 'missing',
      'missing variant fails resolution with VariantNotFoundError',
    );
  }
  try {
    resolveVariants(only(rows, 'A', 'B'), ['A', 'B'], ctx.tenant);
    check(false, 'disabled variant fails resolution');
  } catch (error) {
    check(
      error instanceof VariantUnavailableError && error.variantIds.join() === 'B',
      'disabled variant fails resolution with VariantUnavailableError',
    );
  }
  check(
    !(await reader.variants({ ...ctx, tenant: id('other') }, ['A'], signal)).length,
    "another tenant's variant looks absent",
  );
  check(!(await reader.variants(ctx, ['X'], signal)).length, 'foreign row looks absent');
  const full = ['A', 'B', ...batch.map((v) => v.id)];
  check(
    (await reader.variants(ctx, full, signal)).length === 100,
    'a batch of 100 IDs is accepted',
  );
  await refuses(
    'a batch of 101 IDs refuses with capacity',
    (s) => reader.variants(ctx, [...full, 'P'], s),
    signal,
    'capacity',
  );
  await refuses(
    'duplicate IDs refuse with invalid',
    (s) => reader.variants(ctx, ['A', 'A'], s),
    signal,
    'invalid',
  );
  await refuses(
    'malformed ID refuses with invalid',
    (s) => reader.variants(ctx, ['a/b'], s),
    signal,
    'invalid',
  );
  await refuses(
    'malformed context refuses with invalid',
    (s) => reader.variants({ tenant: '' } as unknown as Context, ['A'], s),
    signal,
    'invalid',
  );
  await refuses(
    'pre-abort refuses with aborted',
    (s) => reader.variants(ctx, ['A'], s),
    AbortSignal.abort(),
    'aborted',
  );
  const [copy] = await reader.variants(ctx, ['A'], signal);
  Object.assign(copy as object, { sku: 'changed', enabled: false });
  const [again] = await reader.variants(ctx, ['A'], signal);
  check(again?.sku === 'S' && again.enabled, 'results are detached copies');
}
