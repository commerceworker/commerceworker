# @commerceworker/promotion

Add the workspace dependency with `workspace:*`. Rules apply in ascending priority and ASCII rule-ID order over the remaining eligible balance. Within an exclusive group, the first rule awarding a positive discount wins. Validity begins at startsAt and ends immediately before endsAt.

```ts
import { applyPromotions } from '@commerceworker/promotion'
import { currency, money } from '@commerceworker/money'

const usd = currency('USD')
const result = applyPromotions([{ id: 'line', variantId: 'book', gross: money(101n, usd) }],
  [{ id: 'sale', priority: 1, startsAt: 0, endsAt: 100, kind: 'percentage',
    bps: 5000, rounding: 'halfEven' }], 1)
if (result.lines[0]?.discount.minor !== 50n) throw Error('Unexpected discount')
```

Each applied entry preserves the rule ID and line ID for the order snapshot. A fixed rule allocates at most the eligible remaining balance. A percentage rule rounds the eligible total once before allocating the resulting minor units. An empty basket returns `{ lines: [], applied: [] }`.

Malformed lines or rules throw `CommerceError('invalid')`, including duplicate IDs, a negative amount, `bps` above 10,000, an unknown rounding mode and `endsAt <= startsAt`. More than 100 lines or 32 rules (configurable through `limits`) throws `capacity`. An amount in a currency other than the first line's throws `currency`.
