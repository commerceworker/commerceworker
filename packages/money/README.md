# @commerce-primitives/money

Use `@commerce-primitives/money` as a workspace dependency with `workspace:*`. Money uses bigint minor units in memory and canonical integer strings on the wire.

```ts
import { allocate, currency, parseMoney } from '@commerce-primitives/money'

const discount = parseMoney('0.05', currency('USD'))
const lines = allocate(discount, ['C', 'A', 'B'].map(id => ({ id, weight: 1n })))
if (lines[0]?.amount.minor !== 1n) throw Error('Expected one cent for C')
```

Allocation returns lines in input order. Equal remainders resolve by ASCII line ID. Decimal input must already fit the currency's precision. Use roundRatio with an explicit mode for fractional results.

The currency snapshot uses SIX List One dated 2026-09-17, SHA-256 `33139b438657d1cee116ba737807ea71d19d6de4b90f799a09c56f0cc6a1b0ff`. To update, review the source date and amendments, select entries with numeric CcyMnrUnts, deduplicate by Ccy, and review additions, retirements and exponent changes before updating currencies.ts and its revision. Persist the revision and exponent with historical order amounts. [SIX List One XML](https://www.six-group.com/dam/download/financial-information/data-center/iso-currrency/lists/list-one.xml)
