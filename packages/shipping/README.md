# @commerceworker/shipping

Add the workspace dependency with `workspace:*`. A shipping request carries the selected service, destination zone and physical lines with integer weights, quantities and discounted amounts. The engine skips the provider for wholly digital orders.

```ts
import { selectOffer } from '@commerceworker/shipping'
import { currency, money } from '@commerceworker/money'
import { id } from '@commerceworker/util'

const offer = selectOffer([{ id: 'ground', tenant: id('shop'), zone: 'west', revision: 'v1',
  charge: money(599n, currency('USD')), taxClass: 'freight', expiresAt: 100 }], 'ground', 99)
if (offer.charge.minor !== 599n) throw Error('Unexpected freight')
```

MemoryShippingTable and testShippingProvider are available from `/testing`. The table matches tenant, currency, zone, service and validity time.
