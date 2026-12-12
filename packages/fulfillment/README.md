# @commerceworker/fulfillment

Use `decideFulfillment` to apply a validated transition to a shipment or digital grant. A pending fulfillment can be allocated or cancelled. An allocated fulfillment can be dispatched or cancelled. A dispatched fulfillment can be marked delivered.

```ts
import { decideFulfillment, type Fulfillment } from '@commerceworker/fulfillment'

const pending: Fulfillment = { id: 'shipment', orderId: 'order', state: 'pending',
  lines: [{ lineId: '1', location: 'west', quantity: 2 }] }
const allocated = decideFulfillment(pending, 'allocate')
const shipped = decideFulfillment(allocated, 'dispatch')
if (shipped.state !== 'dispatched' || pending.state !== 'pending') throw Error('Unexpected state')
```

decideFulfillment returns a new validated record and leaves its input unchanged.

Each fulfillment has an order ID, a fulfillment ID and one or more positive line quantities. Physical slices identify their location. Digital grants use a null location. A line and location pair appears once per fulfillment. Each slice quantity is a positive whole number. decideFulfillment takes an optional third argument, either the slice limit or `{ maxLines, maxQuantity }`. The defaults are 100 slices and quantity 1,000,000 per slice, the highest line quantity cart, inventory and order can be configured to admit, so a placed order can always be allocated, shipped or cancelled. A quantity above the limit, an unknown command or a transition the state machine does not allow throws `CommerceError('invalid')`. Too many slices throw `CapacityError`. The order service coordinates several fulfillments against the same order and stock reservation.
