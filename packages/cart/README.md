# @commerceworker/cart

A cart records purchase intent in one currency. Each edit applies to one expected cart version. Line IDs are decimal ordinals allocated from a persisted high-water mark. Removing a line and adding its variant again assigns a new ID.

```ts
import { CartService } from '@commerceworker/cart'
import { MemoryCommerceStore } from '@commerceworker/events/testing'
import { id, type Context } from '@commerceworker/util'
import { ManualClock } from '@commerceworker/util/testing'

const clock = new ManualClock()
const store = new MemoryCommerceStore(clock)
const carts = new CartService(store, { clock })
const ctx: Context = { tenant: id('merchant'), correlation: id('request') }
const signal = new AbortController().signal
await carts.apply({ ctx, key: id('create'), expected: 0 }, 'basket',
  { kind: 'create', currency: 'USD' }, signal)
const cart = await carts.apply({ ctx, key: id('add'), expected: 1 }, 'basket',
  { kind: 'edit', edits: [{ kind: 'add', variantId: 'book', quantity: 2 }] }, signal)
if (cart.lines[0]?.id !== '1' || cart.version !== 2) throw Error('Unexpected cart')
await carts.close()
await store.close()
await clock.close()
```

Use one edit command to set, remove or add several lines atomically. Each existing line can be targeted once per command. A stale version or missing line rejects the whole edit. Retrying the original command key and expected version returns the original result within the store's replay window.

Lock an open cart with the version accepted by checkout. Conversion and unlock require its checkout ID. An unlock at the expiry boundary yields an expired cart. Open carts have a due marker in the tenant's `cart_expiry` queue. A worker calls `carts.expire(ctx, null, limit, signal)` to process the first page. Pass the returned `next` cursor to the next call until it is null. If a page fails or is cancelled, retry from the cursor passed to that call. Each cart expiry commits separately and removes its due marker, so the retry picks up the remaining carts. Start each later sweep at null. The service checks the current cart version before expiring it. Overlapping workers can report the same cart ID, and the store records one expiry event. The page limit defaults to a maximum of 100 carts and can be configured with `maxSweep` (at most 1,000). A limit outside that range throws `CommerceError('invalid')`.

Each page returns `{ items, failures, next }`. A cart that cannot be expired, for example because its stored row no longer decodes, does not stop the page. It is listed in `failures` as `{ id, code }`, and its due marker moves later in the same commit as a `cart_expiry_failure` record and a `cart.expiry_deferred` event. The first delay is `expiryBackoffMs` (default 60 seconds) and doubles on each consecutive failure, up to one day. After `maxExpiryFailures` consecutive failures (default 8), the cart leaves the queue, the record is marked `parked: true` and a `cart.expiry_parked` event is written. A parked cart needs manual reconciliation; it can still be expired with an `expire` command. If another command settles a cart while its expiry is failing, the deferral removes the due entry instead of rescheduling it. Cancellation rejects the whole page and records nothing for the cart in progress.

A busy tenant can have more carts become due between page reads. The [bounded worker example](../../examples/reservations/expire-carts.ts) reads up to four pages of 50 carts per invocation. Save its returned cursor for that tenant and pass it to the next invocation. On failure, retry with the last saved cursor.

For a composite transaction, prepareCart takes the previously loaded snapshot, expected version, action, current time and limits. Its guarded mutation includes the same deadline and audit facts as CartService. The store must check the deadline when committing. The service defaults to a 24-hour TTL, 100 lines, 100 edits and quantity 9,999. The constructor rejects unknown options and values above the ceilings: 500 lines, 500 edits, quantity 1,000,000 and a TTL of 365 days. These ceilings assume a store that accepts 512 facts per commit and 128 KiB per snapshot, like the in-memory store. An edit writes at most one fact per edit plus one for the cart, and 500 worst-case lines (128-byte variant IDs) stay under 96 KiB.

Limits apply when admitting a command. Stored carts are decoded against fixed read ceilings of 1,000 lines and quantity 1,000,000, so lowering a limit never makes an existing cart unreadable. A cart above a lowered line limit can still be locked, converted, cancelled or reduced, but an edit that adds a line must fit the new limit. Cart validates currency syntax. Pricing validates the currency against the sales table.

### Repeated edit baseline

Run `node examples/reservations/cart-benchmark.ts` from the workspace root. The fixture alternates the last line’s quantity between one and two. It measures transaction preparation separately from a full `CartService.apply` with a fresh command key, an in-memory commit, audit facts and a receipt.

Each row gives the median of five local Node 26.5.0 arm64 runs. Each run warmed up with 20 edits and measured 100. Allocation is cumulative V8 heap allocation per edit, reported when the runtime exposes the counter.

| Cart lines | Prepare ms/edit | Prepare KiB/edit | Full service ms/edit | Full service KiB/edit |
|---:|---:|---:|---:|---:|
| 1 | 0.0043 | 20.5 | 0.297 | 363 |
| 10 | 0.0078 | 20.0 | 0.336 | 381 |
| 100 | 0.0285 | 105.0 | 1.015 | 1,470 |
