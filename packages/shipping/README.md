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

selectOffer returns the validated offer with the given ID while `at` is before its `expiresAt`. A malformed, duplicate, unknown or expired offer throws `CommerceError('invalid')`. A response with more than `limit` offers (default 16) throws `CapacityError`. validateShipment refuses malformed requests with `CommerceError('invalid')`.

MemoryShippingTable and testShippingProvider are available from `/testing`. Each fixture row is a `ShippingRate`: an offer plus an optional `service`, which defaults to the offer ID, so one service can have several offers. The table matches tenant, currency, zone, service and validity time and returns the matching offers ordered by offer ID. `QuoteEngine` charges the offer the quote request names in `offer`, or by default the one whose ID equals the requested service; a request naming an offer the provider did not return fails with `invalid`. More matches than its `offers` limit (default 16) throw `CapacityError`.
