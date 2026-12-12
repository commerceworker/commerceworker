# @commerce-primitives/tax

Add the workspace dependency with `workspace:*`. Supply a TaxProvider that returns the input line bases, its policy revision and expiring tax buckets. Each bucket names its jurisdiction, component, class, rate, inclusion and rounding policy. Use apportionTax to turn invoice totals into line amounts or validate authoritative line amounts.

```ts
import { apportionTax } from '@commerce-primitives/tax'
import { currency, money } from '@commerce-primitives/money'

const usd = currency('USD')
const parts = apportionTax({ component: 'sales', jurisdiction: 'local', taxClass: 'goods',
  bps: 1000, inclusion: 'additional', method: 'invoice', rounding: 'halfEven',
  lines: ['a', 'b'].map(id => ({ id, taxClass: 'goods', basis: money(5n, usd) })),
  total: money(1n, usd) }, 'halfEven')
if (parts[0]?.amount.minor !== 1n) throw Error('Unexpected allocation')
```

MemoryRateTable in `/testing` uses merchant-supplied rates on a common pre-tax base. For each class it divides discounted prices by one plus the sum of included rates before computing each component. Its line policy rounds each line separately. Its invoice policy rounds the bucket once. A class without configured components is exempt. The adapter contract is testTaxProvider.
