import {
  boundedList,
  type Context,
  fields,
  type Id,
  identifier,
  natural,
  requireValid,
  uniqueIndex,
} from '@commerceworker/util';
import { VariantNotFoundError } from './variant-not-found-error.ts';
import { VariantUnavailableError } from './variant-unavailable-error.ts';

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
/**
 * Validates and copies one untrusted variant row. Accepts only a plain object with the Variant
 * data fields (no accessors or extra keys). Throws `CommerceError('invalid')`.
 */
export function variant(v: Variant): Variant {
  fields(v, ['tenant', 'id', 'sku', 'enabled', 'kind', 'taxClass', 'weightGrams']);
  const { tenant, id, sku, enabled, kind, taxClass, weightGrams } = v;
  requireValid(typeof enabled === 'boolean' && (kind === 'physical' || kind === 'digital'));
  return {
    tenant: identifier(tenant) as Id<'tenant'>,
    id: identifier(id),
    sku: identifier(sku),
    enabled,
    kind,
    taxClass: identifier(taxClass),
    weightGrams: natural(weightGrams),
  };
}
/**
 * Returns one enabled variant per requested ID, in request order.
 *
 * - Duplicate or malformed IDs, malformed or duplicate rows, rows that were not requested and,
 *   when `tenant` is given, rows for another tenant throw `CommerceError('invalid')`.
 * - More than `limit` IDs or rows throws `CapacityError`.
 * - Requested IDs with no row throw `VariantNotFoundError`; otherwise disabled ones throw
 *   `VariantUnavailableError`. Both carry the affected `variantIds` in request order.
 *
 * `tenant` is the trusted request tenant: a row owned by any other tenant is refused.
 */
export function resolveVariants(
  rows: readonly Variant[],
  ids: readonly string[],
  tenant: string,
  limit = 100,
): readonly Variant[] {
  natural(limit, 1);
  const owner = identifier(tenant);
  const wanted = uniqueIndex(ids, (v) => v, limit);
  const found = uniqueIndex(
    boundedList(rows, limit).map((row) => {
      const v = variant(row);
      requireValid(v.tenant === owner && wanted.has(v.id));
      return v;
    }),
    (v) => v.id,
    limit,
  );
  const missing = [...wanted.keys()].filter((k) => !found.has(k));
  if (missing.length) throw new VariantNotFoundError(missing);
  const disabled = [...wanted.keys()].filter((k) => !found.get(k)!.enabled);
  if (disabled.length) throw new VariantUnavailableError(disabled);
  return Array.from(wanted.keys(), (k) => found.get(k)!);
}
export { VariantNotFoundError } from './variant-not-found-error.ts';
export { VariantUnavailableError } from './variant-unavailable-error.ts';
