# @commerce-primitives/order

Construct `OrderService` with a clock and with order, payment and inventory access to the same tenant-local atomic store. Pass a trusted quote from `QuoteEngine` to `place`. Use the order ID as the payment ID. Placement checks price, currency, payment state, physical SKUs and quantities. It allocates the reservation, claims the checkout and archives the accepted quote in one commit. `preparePlacement` exposes that mutation for a checkout that also needs to convert its cart in the same transaction.

Call `history` for original per-line discounts, tax bases, rates, allocations, freight, totals, currency exponent and rule revisions. Monetary fields in the archive are decimal strings in the quote currency's minor units. Historical reads verify the archive digest and work after quote expiry.

Use `apply` with the current order version and a fresh command key for each allocation, dispatch, delivery or withdrawal. Allocated counts describe units assigned to an outstanding shipment. Dispatch moves units into dispatched counts and consumes the corresponding stock at each location. Paid orders require confirmed capture before dispatch. Close after every line has been delivered. The [shipment example](../../examples/post-purchase/ship-order.ts) dispatches one order in two shipments.

Cancelling a wholly undispatched order releases its stock and persists an item in the tenant's `order_cancellation` queue. A worker pages that queue and calls `resumeCancellation` for each ID. Continue on a paced schedule while the result is `cancelling`. Run the payment recovery worker as well for concurrent payment attempts initiated outside the order service. Completion requires a voided or expired authorization, a completely refunded capture, or a free order. Resolve persistent processor uncertainty through merchant reconciliation.

The default limits are 100 order lines, 100 fulfillment records, 4,096 discount allocations and 4,096 tax allocations per quote, and 128 KiB for hashing an archived quote. Store snapshot and transaction limits also apply. Configure larger workloads on both the order service and the backing store.
