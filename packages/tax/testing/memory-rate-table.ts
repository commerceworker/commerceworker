import { roundRatio } from '@commerceworker/money';
import { checkAbort, type Id, id, integer, requireValid } from '@commerceworker/util';
import { type FixtureLimits, FixtureTable } from '@commerceworker/util/testing';
import { calculateBuckets } from '../src/calculate-buckets.ts';
import type { TaxLine, TaxProvider, TaxQuote, TaxRate, TaxRequest } from '../src/index.ts';
import { taxScope } from '../src/tax-scope.ts';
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
        // Read each field once, then validate and store the copies.
        const { tenant, zone, policy, revision, expiresAt, rates } = r;
        const key = [id(tenant), id(zone), id(policy)].join('/');
        requireValid(!policies.has(key));
        policies.add(key);
        requireValid(Array.isArray(rates) && rates.length <= maxRates);
        const seen = new Set<string>();
        const counts = new Map<string, number>();
        const copies = Array.from(rates, (v): TaxRate => {
          const { taxClass, component, jurisdiction, inclusion, bps, method, rounding } = v;
          const k = [id(taxClass), id(component), id(jurisdiction)].join('/');
          requireValid(!seen.has(k));
          seen.add(k);
          const count = (counts.get(taxClass) ?? 0) + 1;
          requireValid(count <= max);
          counts.set(taxClass, count);
          integer(bps, 0, 10000);
          roundRatio(0n, 1n, rounding);
          requireValid(method === 'line' || method === 'invoice');
          requireValid(inclusion === 'included' || inclusion === 'additional');
          return { taxClass, component, jurisdiction, inclusion, bps, method, rounding };
        });
        return {
          tenant,
          zone,
          policy,
          revision: id(revision),
          expiresAt: integer(expiresAt, 0),
          rates: copies,
        };
      },
      options,
    );
    this.#maxLines = integer(options?.lines ?? 101);
    this.#components = max;
  }
  async quote(input: TaxRequest, signal: AbortSignal): Promise<TaxQuote> {
    checkAbort(signal);
    const scope = taxScope(input, this.#maxLines);
    const policies = this.rows(scope.tenant, signal);
    const lines = scope.lines;
    const p = policies.find(
      (row) =>
        row.tenant === scope.tenant &&
        row.zone === scope.zone &&
        row.policy === scope.policy &&
        scope.at < row.expiresAt,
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
        scope.currency,
        this.#maxLines,
        this.#components,
      ),
    );
    return {
      tenant: p.tenant,
      zone: scope.zone,
      service: scope.service,
      revision: p.revision,
      policy: p.policy,
      expiresAt: p.expiresAt,
      lines,
      buckets,
    };
  }
}
