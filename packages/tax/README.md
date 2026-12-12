# @commerceworker/tax

Add the workspace dependency with `workspace:*`. Supply a TaxProvider that returns the input line bases, its policy revision and expiring tax buckets. Each bucket names its jurisdiction, component, class, rate, inclusion and rounding policy. Use apportionTax to turn invoice totals into line amounts or validate authoritative line amounts. Malformed buckets throw `CommerceError('invalid')`; a bucket with more lines than `maxLines` (default 101) throws `CapacityError`.

```ts
import { apportionTax } from '@commerceworker/tax'
import { currency, money } from '@commerceworker/money'

const usd = currency('USD')
const parts = apportionTax({ component: 'sales', jurisdiction: 'local', taxClass: 'goods',
  bps: 1000, inclusion: 'additional', method: 'invoice', rounding: 'halfEven',
  lines: ['a', 'b'].map(id => ({ id, taxClass: 'goods', basis: money(5n, usd) })),
  total: money(1n, usd) }, 'halfEven')
if (parts[0]?.amount.minor !== 1n) throw Error('Unexpected allocation')
```

MemoryRateTable in `/testing` uses merchant-supplied rates on a common pre-tax base. For each class it divides discounted prices by one plus the sum of included rates before computing each component. Its line policy rounds each line separately. Its invoice policy rounds the bucket once. A class without configured components is exempt. The adapter contract is testTaxProvider.

### Rate reconciliation

apportionTax checks every amount against the bucket's stated rate. Rates apply to the pre-tax base, so the expected tax on a basis is `basis * bps / (10000 + includedBps)`, rounded with the bucket's rounding mode. `includedBps` is the combined included rate applicable to each line in this bucket. Pass it in the fourth argument; it defaults to the bucket's own rate for an included bucket and to 0 for an additional one.

- `invoice` buckets: the bucket total must be within `tolerance` of the expected tax on the summed basis.
- `line` buckets: each line amount must be within `tolerance` of the expected tax on that line's basis.
- A bucket with `bps: 0` must have a zero total.

`tolerance` is in minor units and defaults to 1, which allows for a provider that rounds differently. It accepts 0 to 100. A response that claims one rate and charges another, or whose basis does not match its amounts, throws `CommerceError('invalid')`.

```ts
import { apportionTax } from '@commerceworker/tax'
import { currency, money } from '@commerceworker/money'
const usd = currency('USD')
for (const [id, includedBps, basis] of [['a', 1000, 110n], ['b', 0, 100n]] as const) {
  const bucket = { component: 'local', jurisdiction: 'city', taxClass: 'goods', bps: 500,
    method: 'invoice', inclusion: 'additional', rounding: 'halfEven', total: money(5n, usd),
    lines: [{ id, taxClass: 'goods', basis: money(basis, usd) }] } as const
  const [part] = apportionTax(bucket, bucket.rounding, 101, { includedBps, tolerance: 0 })
  if (part?.amount.minor !== 5n) throw Error('Unexpected additional tax')
}
```

testTaxProvider also checks that a quote echoes the requested line bases exactly, that its buckets reconcile to their stated rates, that half-cent lines round differently by line and by invoice, and that a consumer rejects a bucket after its rate or basis is altered.

A tax quote echoes the request’s zone and selected service (including a null service). A provider may return different rates for the same component and jurisdiction on disjoint sets of lines. Each line can occur once per component and jurisdiction. Lines grouped into one bucket must share the same combined included rate. The in-memory table applies each configured rate to all matching lines of its tax class.
