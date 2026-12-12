# @commerceworker/checkout

Give `CheckoutService` a quote engine, inventory, payment and order services, a clock, and their shared atomic store. Use a tenant-local checkout ID reserved for this purchase. The checkout uses that ID for its reservation, payment and order. The [runnable purchase](../../examples/checkout/purchase.ts) shows the full sequence.

1. Call `execute` with `create` and an open cart ID. Send `quote` with the cart’s current version, currency and lines. Read the offer with `quoted(ctx, checkoutId, expectedDigest, signal)`: pass the digest the buyer saw, or null for the current offer. A different current digest is a version conflict. A requote replaces the previous offer. Checkout stores the quote exactly as the engine encoded it and refuses a quote whose digest does not match that encoding, or that contains floats, non-finite numbers, negative or oversized minor units, non-plain objects or sparse arrays. Before saving a paid quote, checkout checks its charge components against the configured payment limit.
2. Send `accept` with the digest the buyer accepted, physical quantities by line and location, and a merchant-bound vault handle. A zero-total purchase takes a null method. Digital lines need no location and consume no physical allocation slices. The receipt confirms the cart lock, stock holds and pending authorization were committed together. Use the same command key and expected version to replay a request.
3. Call `resume` to advance the purchase. A private caller may receive a challenge reference in `awaiting_action`. Resume after the processor confirms the interaction. A completed checkout has a converted cart and a placed order. Capture remains a separate operation before physical dispatch or a digital grant.

A recovery worker calls `recover(ctx, cursor, limit, signal)` for one page of due checkouts. Continue from the returned cursor, then start the next scan at null. The page contains successful checkout IDs in `items`, per-checkout errors in `failures` and newly parked checkout IDs in `parked`. Each failure has an ID, a diagnostic code and a retry class; an error that is not a commerce error is reported as `internal` with retry class `reconcile`. Inspect failures even on the last page. Version conflicts are skipped. Cancellation and page-read errors reject the call without recording failures.

A failed checkout is not retried on every scan. Recovery records the failure against the checkout's current revision and moves its due time back by `pollMs`, doubling after each consecutive failure up to `maxBackoffMs`. After `maxRecoveryFailures` consecutive failures, recovery removes the checkout from the due queue and records a `checkout.recovery_parked` event, so a merchant can reconcile it. Each deferral records a `checkout.recovery_deferred` event. `recoveryStatus(ctx, checkoutId, signal)` returns the failure count, whether the checkout is parked and the last diagnostic code. Any new checkout revision, such as one written by a successful `resume`, restarts the count and schedules the checkout again. Run the payment recovery worker for pending processor attempts. Services borrow their dependencies.

Cancellation unlocks the cart and releases held stock in one commit. If the original lock was already released, cleanup guards the current cart version and preserves subsequent edits and locks. The checkout retains its intended terminal state through compensation. A late approval requires a void. An unexpected capture requires a refund. A checkout whose processor outcome remains ambiguous stays recoverable for merchant reconciliation. The provider must enforce submission deadlines at its effect boundary and give authoritative lookup results for its declared retention period.

Checkout limits, with their defaults and allowed ranges:

| Option | Default | Range |
| --- | --- | --- |
| `ttlMs` | 15 minutes | 1 second to 24 hours |
| `pollMs` | 30 seconds | 1 second to 1 hour, at most `ttlMs` |
| `maxBackoffMs` | 1 hour | `pollMs` to 24 hours |
| `maxRecoveryFailures` | 8 | 1 to 100 |
| `maxPage` | 200 checkouts per recovery page | 1 to 1000 |
| `maxSlices` | 100 allocation slices | 1 to 1000 |
| `maxRules` | 32 discount rules | 1 to 1000 |
| `snapshotBytes` | 128 KiB of encoded quote data | 1 KiB to 1 MiB |
| `cartLimits.maxLines` | 100 | 1 to 1000 |
| `cartLimits.maxQuantity` | 9999 | 1 to 1000000 |

The constructor throws `TypeError` for an unknown option or cart limit key and `RangeError` for a value outside its range. Keep `snapshotBytes` below the store's snapshot limit, because the stored quote adds JSON escaping and a small envelope; a store that refuses the write fails the quote with `capacity`. Pricing also refuses, with `capacity` and before saving the offer, a quote the order service's placement limits could not hold (`OrderService.checkQuote`) or whose charge components exceed the payment service's `maxComponents`. `maxSlices` and `cartLimits.maxLines` must not exceed the inventory service's line limit; when the inventory service exposes `maxLines`, the constructor checks this. The accepted deadline is the earliest checkout, cart, quote or stock-hold expiry. The store’s encoded snapshot limit also applies. Refund component IDs refer to the persisted quote arrays: `line_0` is the first line’s discounted amount including embedded tax, `freight` is the freight charge, and `tax_0` refers to a separately charged tax at index zero. Included taxes remain recorded in the quote.
