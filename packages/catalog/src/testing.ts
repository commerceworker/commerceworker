export { MemoryCatalogReader } from '../testing/memory-catalog-reader.ts';

import { type Context, id, requireValid } from '@commerce-primitives/util';
import { expectRefusal } from '@commerce-primitives/util/testing';
import { type CatalogReader, resolveVariants, type Variant } from './index.ts';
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
  const reader = create([base, { ...base, id: 'B', enabled: false }]);
  const rows = await reader.variants(ctx, ['A', 'B', 'missing'], signal);
  requireValid(rows.length === 2 && rows.some((r) => r.id === 'B' && !r.enabled));
  requireValid(
    resolveVariants(
      rows.filter((v) => v.enabled),
      ['A'],
    )[0]?.kind === 'digital',
  );
  requireValid(!(await reader.variants({ ...ctx, tenant: id('other') }, ['A'], signal)).length);
  await expectRefusal((s) => reader.variants(ctx, ['A', 'A'], s), signal);
  await expectRefusal((s) => reader.variants(ctx, ['A'], s), AbortSignal.abort());
}
