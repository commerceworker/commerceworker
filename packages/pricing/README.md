# @commerceworker/pricing

Add the workspace dependency with `workspace:*`. QuoteEngine takes a CatalogReader, PricingProvider, ShippingProvider, TaxProvider and Clock. The request specifies one currency, a cart version, a price list, rules and their revision, a destination zone and a tax policy. Set service to null for a digital-only basket. Reserve the line ID `freight` for shipping tax.

Run the following example from examples/quotes in the workspace. The fixture supplies all four providers.

<!-- readme-test: cwd=examples/quotes -->
```ts
import { QuoteEngine } from '@commerceworker/pricing'
import { basket } from './basket.ts'

const { options, request } = basket()
const engine = new QuoteEngine(options)
try {
  const quote = await engine.quote(request, new AbortController().signal)
  if (quote.totals.payable.minor !== 369n) throw Error('Unexpected quote')
} finally {
  await engine.close()
}
```

The quote freezes its returned records and includes currency metadata, applied discounts, tax components, freight and provider revisions. Its input digest identifies the ordered commercial request. Its snapshot digest includes the calculated amounts and expiry. Reuse requires the same cart version and a live quote. The earliest provider deadline, promotion boundary or configured TTL controls expiry.

MemoryPriceBook and testPricingProvider are available from `/testing`. The table selects the highest qualifying minimum quantity per line under a single price-book revision. The engine defaults to 100 merchandise lines, 32 promotions, 16 shipping offers, 8 tax components per line, a 5-second provider timeout and a 15-second quote timeout.

The engine checks every tax bucket against its stated rate before issuing a quote, using apportionTax from `@commerceworker/tax`. A provider amount may differ from the stated rate applied to its basis by at most `taxTolerance` minor units: per line for line-rounded buckets, per bucket for invoice-rounded ones. `taxTolerance` defaults to 1 and accepts 0 to 100. A response outside the tolerance is refused with `CommerceError('invalid')`.

Malformed requests are refused with `CommerceError('invalid')`. Provider failures that are not a CommerceError are reported as `internal`. The engine asks the shipping provider for the request's `service` and charges the returned offer named by the request's optional `offer`, by default the one whose ID equals `service`. Naming the default offer is the same request, with the same digest, as omitting it; `offer` must be absent or null when `service` is null. The engine passes the request tenant to resolveVariants so variants from another tenant are refused. Limit options have ceilings: `maxLines` 10000, `maxRules` 1000, `maxOffers` 1000, `maxComponents` 64 and `ttlMs` 31 days. Out-of-range options throw `RangeError`. Closing the engine aborts its work. Injected providers and the clock remain caller-owned.

### Performance baseline

Run `node examples/quotes/benchmark.ts` from the workspace root. The fixture uses equal price lines, 32 fixed promotions, taxable freight, included and additional merchandise taxes, and a new cart version per quote. After 10 warmup calls, the benchmark averages 100 calls. Provider time is included in total time. Allocation counts cumulative V8 heap allocation during the measurement.

| Lines | Total ms/quote | Memory provider ms/quote | Allocated MiB/quote |
|---:|---:|---:|---:|
| 1 | 0.29 | 0.015 | 0.46 |
| 10 | 0.44 | 0.021 | 0.89 |
| 100 | 1.86 | 0.065 | 5.07 |

These are local Node 26.5.0 measurements. The main pricing entry measured 7.0 KiB minified and gzipped against its 12 KiB budget.
