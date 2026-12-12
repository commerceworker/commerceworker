import {
  boundedList,
  type Context,
  type Id,
  id,
  integer,
  requireValid,
  uniqueIndex,
} from '@commerce-primitives/util';
export interface Variant {
  readonly tenant: Id<'tenant'>;
  readonly id: string;
  readonly sku: string;
  readonly enabled: boolean;
  readonly kind: 'physical' | 'digital';
  readonly taxClass: string;
  readonly weightGrams: number;
}
export interface CatalogReader {
  variants(ctx: Context, ids: readonly string[], signal: AbortSignal): Promise<readonly Variant[]>;
}
export function variant(v: Variant): Variant {
  const { enabled, kind } = v;
  requireValid(typeof enabled === 'boolean' && (kind === 'physical' || kind === 'digital'));
  return {
    tenant: id(v.tenant),
    id: id(v.id),
    sku: id(v.sku),
    enabled,
    kind,
    taxClass: id(v.taxClass),
    weightGrams: integer(v.weightGrams, 0),
  };
}
export function resolveVariants(
  rows: readonly Variant[],
  ids: readonly string[],
  limit = 100,
): readonly Variant[] {
  const wanted = uniqueIndex(ids, (v) => v, limit);
  const found = uniqueIndex(boundedList(rows, limit).map(variant), (v) => v.id, limit);
  requireValid(found.size === wanted.size);
  return Array.from(wanted.keys(), (k) => {
    const v = found.get(k);
    requireValid(v?.enabled);
    return v;
  });
}
