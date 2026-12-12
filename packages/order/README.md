# @commerceworker/order

Construct `OrderService` with a clock and with order, payment and inventory access to the same tenant-local atomic store. Pass `place` a quote issued by `QuoteEngine`; checkout does this for you. `place` trusts its caller to supply an engine-issued quote. The quote digest is an unkeyed SHA-256 over the quote's own fields, so it detects a quote that changed after issue, not a forged one. Never pass `place` a quote that came from an untrusted client. Use the order ID as the payment ID. Placement checks price, currency, payment state, physical SKUs and quantities. It allocates the reservation, claims the checkout and archives the accepted quote in one commit. `preparePlacement` exposes that mutation for a checkout that also needs to convert its cart in the same transaction. `checkQuote(quote, signal)` runs placement's line, allocation and snapshot-size checks without I/O; checkout calls it when it prices a cart, so a quote the order could not hold is refused with `capacity` before any payment is authorized.

A paid order's payment must carry exactly the components `paymentComponents(archiveQuote(quote))` returns, none of them refunded or reserved:

- `line_<i>` for each quote line, at its discounted net amount, with the line's quantity as units.
- `freight` at the shipping charge, with one unit, when a shipping service is selected.
- `tax_<j>` for each additional tax allocation, with the taxed line's quantity as units (one for freight tax).

`<i>` and `<j>` are positions in the quote's `lines` and `taxes`. Placement rejects a lump-sum or otherwise different component set.

Call `history`, or `OrderHistory.history`, for original per-line discounts, tax bases, rates, allocations, freight, totals, currency exponent and rule revisions. Monetary fields in the archive are decimal strings in the quote currency's minor units. Historical reads decode the stored archive with `readArchivedQuote`, verify its digest and work after quote expiry. Stored orders and archives are read against the fixed ceilings in `orderReadCeilings`, so lowering a configured limit never makes history unreadable.

Use `apply` with the current order version and a fresh command key for each allocation, dispatch, delivery or withdrawal. Allocated counts describe units assigned to an outstanding shipment. Dispatch moves units into dispatched counts and consumes the corresponding stock at each location. Close after every line has been delivered.

Paid orders require a captured payment before dispatch or close. Refunds affect both:

- A pending refund on any component blocks dispatch and close until the refund settles.
- Dispatch of a line requires that the line's dispatched total, including this shipment, does not exceed the units still funded (units minus returned) on its `line_<i>` component and on each of its `tax_<j>` components. After all units of a line are refunded, that line cannot ship; other lines still can. A refund after a partial shipment also reduces what can still ship.
- Freight refunds do not block dispatch. Settled refunds do not block close.

The [shipment example](../../examples/post-purchase/ship-order.ts) dispatches one order in two shipments.

Cancelling a wholly undispatched order releases its stock and persists an item in the tenant's `order_cancellation` queue. Run `OrderCancellationWorker.run` on a paced schedule to page that queue. For each order it confirms the stock release, reverses the payment and marks the order cancelled. The page reports cancelled, deferred and parked order IDs and a `failures` list of `{ id, code }`. An abort stops the page; any other failure is reported and the page continues. When an order cannot finish yet, because the reversal is unconfirmed or a step failed, the worker moves its queue entry later. The delay starts at `retryBaseMs` (default 60 seconds) and doubles up to `retryMaxMs` (default one hour). A void or refund still in flight at the processor, such as a slow bank refund, never counts toward parking: the worker keeps polling at most every `retryMaxMs`. A reversal that came back declined is retried on the next run but counts toward parking, with reason `unreversed`. After `maxFailures` consecutive errors (default 8) the order is parked: removed from the queue and recorded with `state: 'parked'`, which `attempt` returns. Resolve parked orders through merchant reconciliation, then call `resume` (or `OrderService.resumeCancellation`) for the order. Run the payment recovery worker as well for concurrent payment attempts initiated outside the order service. Completion requires a voided or expired authorization, a completely refunded capture, or a free order.

## Limits

| Option          | Default | Ceiling   | Applies to                                       |
| --------------- | ------- | --------- | ------------------------------------------------ |
| `lines`         | 100     | 1,000     | Lines per quote and order                        |
| `fulfillments`  | 100     | 1,000     | Fulfillment records per order                    |
| `allocations`   | 256     | 16,384    | Discount allocations, and tax allocations, per quote |
| `slices`        | 1,000   | 100,000   | Stock slices per reservation                     |
| `snapshotBytes` | 128 KiB | 4 MiB     | Canonical size of the archived quote at placement |

The constructor throws `RangeError` when `snapshotBytes` is smaller than 1,024 + 256 × `lines` + 352 × `allocations` bytes, and `TypeError` for an unknown option. Configured limits apply when admitting new data; stored records are read against the ceilings. Store snapshot and transaction limits also apply. Configure larger workloads on both the order service and the backing store. A quote can carry one tax allocation per line and tax component, so a pricing engine allowing 100 lines and 8 components can issue up to 800. Set `allocations` (and `snapshotBytes`) to cover the largest quote your pricing configuration can produce, or checkout refuses it with `capacity` when pricing.

Before placing an order against an authorization, the service confirms it with the processor and guards the observed payment version in the order commit. An inconclusive lookup returns a transient error. An expired authorization prevents placement.
