# @commerce-primitives/inventory

InventoryService records on-hand, held and allocated quantities per tenant, SKU and location. A reservation takes every requested physical slice in one commit. Digital lines require no stock. A physical order line can be split across locations.

```ts
import { InventoryService } from '@commerce-primitives/inventory'
import { MemoryCommerceStore } from '@commerce-primitives/events/testing'
import { id, type Context } from '@commerce-primitives/util'
import { ManualClock } from '@commerce-primitives/util/testing'

const clock = new ManualClock()
const store = new MemoryCommerceStore(clock)
const inventory = new InventoryService(store, clock)
const ctx: Context = { tenant: id('merchant'), correlation: id('request') }
const signal = new AbortController().signal
const stock = { sku: 'book', location: 'west' }
await inventory.adjust({ ctx, key: id('receive'), expected: 0 }, stock, 3, signal)
const hold = await inventory.reserve({ ctx, key: id('hold'), expected: 0 },
  { id: 'reservation', checkoutId: 'checkout',
    lines: [{ ...stock, kind: 'physical', lineId: '1', quantity: 2 }] }, signal)
await inventory.settle({ ctx, key: id('place'), expected: hold.version },
  { kind: 'allocate', id: hold.id, checkoutId: 'checkout', orderId: 'order' }, signal)
if ((await inventory.level(ctx, stock, signal))?.allocated !== 2) throw Error('Expected allocation')
await inventory.close()
await store.close()
await clock.close()
```

**Expiry.** Holds default to 15 minutes. Allocation requires a live hold at commit time. If a new request encounters expired stock, InventoryBusyError carries a reservationId. Call expireOne for that tenant and reservation, then retry the original command key. For scheduled recovery, call expire with a tenant, cursor and page size. Continue using the returned cursor and start the next sweep at null. A slow sweeper may delay availability.

**Settlement.** Allocation transfers a hold to one order. Dispatch identifies the order and exact line/location quantities, decreasing on-hand and allocated together. Release after partial dispatch frees the remaining allocation and preserves the consumed quantities. Every retry uses the original key, input and expected reservation version. A separate stock adjustment records newly received or returned physical units.

**Composition.** prepareReserve and prepareSettlement produce tenant-bound mutations without writing. Combine disjoint mutations with mergeMutations from events, then commit them with one command receipt. A version conflict requires rebuilding the entire decision from fresh snapshots. [Atomic cart lock and stock hold example](../../examples/reservations/place-hold.ts)

Default bounds are 100 input slices, 100 distinct stock keys, 1,000 held slices per stock key, quantity 9,999 per slice and 100 expirations per page. Store byte, record and transaction limits also apply. The shared clock must agree with the store's authoritative commit time. Closing the service releases its own deadline timers. The caller owns the store and the clock.
