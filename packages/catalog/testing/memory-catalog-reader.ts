import { type Context, checkAbort, context, integer, uniqueIndex } from '@commerceworker/util';
import { type FixtureLimits, FixtureTable } from '@commerceworker/util/testing';
import { type CatalogReader, type Variant, variant } from '../src/index.ts';
export class MemoryCatalogReader extends FixtureTable<Variant> implements CatalogReader {
  #batch: number;
  constructor(
    rows: readonly Variant[],
    options: FixtureLimits & { readonly maxBatch?: number } = {},
  ) {
    const seen = new Set<string>();
    super(
      rows,
      (input) => {
        const row = variant(input);
        const key = `${row.tenant}/${row.id}`;
        if (seen.has(key)) throw new TypeError('Duplicate variant');
        seen.add(key);
        return row;
      },
      options,
    );
    this.#batch = integer(options.maxBatch ?? 100);
  }
  async variants(
    ctx: Context,
    ids: readonly string[],
    signal: AbortSignal,
  ): Promise<readonly Variant[]> {
    checkAbort(signal);
    // Validate the request before touching data: bad input is CommerceError('invalid').
    const { tenant } = context(ctx);
    const wanted = uniqueIndex(ids, (v) => v, this.#batch);
    await null;
    const rows = this.rows(tenant, signal);
    return rows.filter((v) => wanted.has(v.id)).map((v) => ({ ...v }));
  }
}
