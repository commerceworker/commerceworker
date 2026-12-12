# @commerce-primitives/checkout

Give `CheckoutService` a quote engine, inventory, payment and order services, a clock, and their shared atomic store. Use a tenant-local checkout ID reserved for this purchase. The checkout uses that ID for its reservation, payment and order. The [runnable purchase](../../examples/checkout/purchase.ts) shows the full sequence.

1. Call `execute` with `create` and an open cart ID. Send `quote` with the cart’s current version, currency and lines. Read the offer with `quoted`. A requote replaces the previous offer.
2. Send `accept` with the digest the buyer accepted, physical quantities by line and location, and a merchant-bound vault handle. A zero-total purchase takes a null method. A digital line needs no location. The receipt confirms the cart lock, stock holds and pending authorization were committed together. Use the same command key and expected version to replay a request.
3. Call `resume` to advance the purchase. A private caller may receive a challenge reference in `awaiting_action`. Resume after the processor confirms the interaction. A completed checkout has a converted cart and a placed order. Capture remains a separate operation before physical dispatch or a digital grant.

A recovery worker calls `recover(ctx, cursor, limit, signal)` for one page of due checkouts. Continue from the returned cursor, then start the next scan at null. The worker returns checkout IDs. Run the payment recovery worker for pending processor attempts. Services borrow their dependencies.

Cancellation unlocks the cart and releases held stock in one commit. The checkout retains its intended terminal state through compensation. A late approval requires a void. An unexpected capture requires a refund. A checkout whose processor outcome remains ambiguous stays recoverable for merchant reconciliation. The provider must enforce submission deadlines at its effect boundary and give authoritative lookup results for its declared retention period.

Checkout defaults are a 15-minute lifetime, a 30-second pending poll interval, 100 allocation slices, 128 KiB of encoded quote data and 200 entries per recovery page. The accepted deadline is the earliest checkout, cart, quote or stock-hold expiry. The store’s encoded snapshot limit also applies. Refund component IDs refer to the persisted quote arrays: `line_0` is the first line’s discounted amount including embedded tax, `freight` is the freight charge, and `tax_0` refers to a separately charged tax at index zero. Included taxes remain recorded in the quote.
