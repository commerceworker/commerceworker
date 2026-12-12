import { roundRatio } from '@commerce-primitives/money';
import { type Id, id, integer, requireValid } from '@commerce-primitives/util';
import { type FixtureLimits, FixtureTable } from '@commerce-primitives/util/testing';
import { calculateBuckets } from '../src/calculate-buckets.ts';
import {
  type TaxLine,
  type TaxProvider,
  type TaxQuote,
  type TaxRate,
  type TaxRequest,
  taxLines,
} from '../src/index.ts';
export interface RatePolicy {
  readonly tenant: Id<'tenant'>;
  readonly zone: string;
  readonly policy: string;
  readonly revision: string;
  readonly expiresAt: number;
  readonly rates: readonly TaxRate[];
}
export class MemoryRateTable extends FixtureTable<RatePolicy> implements TaxProvider {
  #maxLines: number;
  #components: number;
  constructor(
    rows: readonly RatePolicy[],
    options?: FixtureLimits & {
      readonly lines?: number;
      readonly components?: number;
      readonly rates?: number;
    },
  ) {
    const max = integer(options?.components ?? 8);
    const maxRates = integer(options?.rates ?? 128);
    const policies = new Set<string>();
    super(
      rows,
      (r) => {
        const key = [id(r.tenant), id(r.zone), id(r.policy)].join('/');
        requireValid(!policies.has(key));
        policies.add(key);
        id(r.revision);
        integer(r.expiresAt, 0);
        requireValid(r.rates.length <= maxRates);
        const seen = new Set<string>();
        const counts = new Map<string, number>();
        const rates = r.rates.map((v) => {
          const k = [id(v.taxClass), id(v.component), id(v.jurisdiction)].join('/');
          requireValid(!seen.has(k));
          seen.add(k);
          const count = (counts.get(v.taxClass) ?? 0) + 1;
          requireValid(count <= max);
          counts.set(v.taxClass, count);
          integer(v.bps, 0, 10000);
          roundRatio(0n, 1n, v.rounding);
          requireValid(v.method === 'line' || v.method === 'invoice');
          requireValid(v.inclusion === 'included' || v.inclusion === 'additional');
          return {
            taxClass: v.taxClass,
            component: v.component,
            jurisdiction: v.jurisdiction,
            inclusion: v.inclusion,
            bps: v.bps,
            method: v.method,
            rounding: v.rounding,
          };
        });
        return {
          tenant: r.tenant,
          zone: r.zone,
          policy: r.policy,
          revision: r.revision,
          expiresAt: r.expiresAt,
          rates,
        };
      },
      options,
    );
    this.#maxLines = integer(options?.lines ?? 101);
    this.#components = max;
  }
  async quote(input: TaxRequest, signal: AbortSignal): Promise<TaxQuote> {
    const policies = this.rows(input.ctx.tenant, signal);
    const lines = taxLines(input, this.#maxLines);
    const p = policies.find(
      (row) =>
        row.tenant === input.ctx.tenant &&
        row.zone === input.zone &&
        row.policy === input.policy &&
        input.at < row.expiresAt,
    );
    requireValid(p);
    const groups = new Map<string, TaxLine[]>();
    for (const l of lines) {
      let group = groups.get(l.taxClass);
      if (!group) {
        group = [];
        groups.set(l.taxClass, group);
      }
      group.push(l);
    }
    const buckets = [...groups].flatMap(([k, g]) =>
      calculateBuckets(
        g,
        p.rates.filter((r) => r.taxClass === k),
        input.currency,
        this.#maxLines,
        this.#components,
      ),
    );
    return {
      tenant: p.tenant,
      revision: p.revision,
      policy: p.policy,
      expiresAt: p.expiresAt,
      lines,
      buckets,
    };
  }
}
