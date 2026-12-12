# @commerceworker/inventory

InventoryService records on-hand, held and allocated quantities per tenant, SKU and location. A reservation takes every requested physical slice in one commit. Digital lines require no stock. A physical order line can be split across locations.

```ts
import { InventoryService } from '@commerceworker/inventory'
import { MemoryCommerceStore } from '@commerceworker/events/testing'
import { id, type Context } from '@commerceworker/util'
import { ManualClock } from '@commerceworker/util/testing'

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

Each page returns `{ items, failures, next }`. A reservation that cannot be expired, for example because its row no longer decodes or stock writes keep winning the race, does not stop the page. It is listed in `failures` as `{ id, code }`, and its due marker moves later in the same commit as a `reservation_expiry_failure` record and a `reservation.expiry_deferred` event. The first delay is `expiryBackoffMs` (default 60 seconds) and doubles on each consecutive failure, up to one day. After `maxExpiryFailures` consecutive failures (default 8), the reservation leaves the queue, the record is marked `parked: true` and a `reservation.expiry_parked` event is written. A parked hold still counts against stock until it is reconciled manually, for example with expireOne or release. expireOne itself still rejects after a second version conflict. If another command settles the reservation while its expiry is failing, the deferral removes the due entry instead of rescheduling it. Cancellation rejects the whole page.

**Settlement.** Allocation transfers a hold to one order. Dispatch identifies the order and exact line/location quantities, decreasing on-hand and allocated together. Each reservation slice keeps a fixed `quantity` and two counters, `consumed` and `released`. A slice is never split. Dispatch adds to `consumed`, and the reservation stays `allocated` until every slice is fully consumed, when it becomes `consumed`. Release after partial dispatch sets `released` to the unconsumed remainder of each slice, returns that remainder from allocated stock and preserves the consumed quantities. `remainingReservationQuantity` gives `quantity - consumed - released` for a slice. Every retry uses the original key, input and expected reservation version. A separate stock adjustment records newly received or returned physical units.

**Composition.** prepareReserve and prepareSettlement produce tenant-bound mutations without writing. Combine disjoint mutations with mergeMutations from events, then commit them with one command receipt. A version conflict requires rebuilding the entire decision from fresh snapshots. [Atomic cart lock and stock hold example](../../examples/reservations/place-hold.ts)

Default bounds are 100 input slices, 100 distinct stock keys, 500 held slices per stock key, quantity 9,999 per slice, a 15-minute hold and 100 expirations per page. The constructor rejects unknown limits and values above the ceilings: 250 input slices, 500 stock keys, `maxLines + maxKeys` of 511, 600 held slices per stock key, quantity 1,000,000, a 30-day hold and 1,000 expirations per page. These ceilings assume a store that accepts 512 facts and records per commit and 128 KiB per snapshot, like the in-memory store. A hold writes one reservation fact, one fact per slice and one record and fact per stock key. Each held entry on a stock level stores the reservation ID, which can be 128 bytes, so 600 entries take about 127 KiB. Use shorter reservation IDs or a lower `maxLiveSlices` if your store has a smaller snapshot limit.

The read-only `inventory.maxLines` property returns the configured line limit, so a caller that builds holds, such as checkout, can check its own limits against it. Limits apply when admitting a hold or settlement. Stored stock levels and reservations are decoded against fixed read ceilings of 1,000 slices and quantity 1,000,000, so lowering a limit never makes existing rows unreadable. Store byte, record and transaction limits also apply. The shared clock must agree with the store's authoritative commit time. Closing the service releases its own deadline timers. The caller owns the store and the clock.

A coordinator can call `verifyPreparedHold` before composing a reservation with other writes. It checks the reservation against the requested lines, reloads the affected stock, and returns the verified mutation with its version guards, audit facts, and expiry entry.
