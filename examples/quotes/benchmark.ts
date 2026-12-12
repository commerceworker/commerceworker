import { getHeapStatistics } from 'node:v8';
import { type PriceRequest, QuoteEngine } from '@commerce-primitives/pricing';
import type { PromotionRule } from '@commerce-primitives/promotion';
import type { ShippingRequest } from '@commerce-primitives/shipping';
import type { TaxRequest } from '@commerce-primitives/tax';
import type { Context } from '@commerce-primitives/util';
import { basket } from './basket.ts';

const signal = new AbortController().signal;
for (const count of [1, 10, 100]) {
  const { options, request } = basket(count);
  let providerMs = 0;
  async function measure<T>(call: () => Promise<T>) {
    const start = performance.now();
    try {
      return await call();
    } finally {
      providerMs += performance.now() - start;
    }
  }
  const engine = new QuoteEngine({
    ...options,
    catalog: {
      variants: (ctx: Context, ids: readonly string[], s: AbortSignal) =>
        measure(() => options.catalog.variants(ctx, ids, s)),
    },
    prices: {
      quote: (i: PriceRequest, s: AbortSignal) => measure(() => options.prices.quote(i, s)),
    },
    shipping: {
      quote: (i: ShippingRequest, s: AbortSignal) => measure(() => options.shipping.quote(i, s)),
    },
    tax: { quote: (i: TaxRequest, s: AbortSignal) => measure(() => options.tax.quote(i, s)) },
  });
  const rules: PromotionRule[] = Array.from({ length: 32 }, (_, i) => ({
    ...request.rules[0]!,
    id: `rule${i}`,
  }));
  async function edited(version: number) {
    return engine.quote({ ...request, cartVersion: version, rules }, signal);
  }
  for (let i = 1; i <= 10; i++) await edited(i);
  providerMs = 0;
  const allocated = () => {
    const stats = getHeapStatistics();
    return 'total_allocated_bytes' in stats ? Number(stats.total_allocated_bytes) : null;
  };
  const before = allocated();
  const start = performance.now();
  for (let version = 1; version <= 100; version++) await edited(version);
  const elapsed = performance.now() - start;
  const after = allocated();
  console.log(
    JSON.stringify({
      lines: count,
      rules: rules.length,
      samples: 100,
      msPerQuote: elapsed / 100,
      providerMsPerQuote: providerMs / 100,
      allocatedBytesPerQuote: after !== null && before !== null ? (after - before) / 100 : null,
    }),
  );
  await engine.close();
}
