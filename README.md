# CommerceWorker

The workspace provides fifteen portable TypeScript packages for exact arithmetic, atomic state changes, quotes, carts, stock reservations, payments, signed deliveries, orders, fulfillment and checkout. Install packages under `@commerceworker`, for example `@commerceworker/catalog`. To migrate an existing app, update its dependency names and import paths, including `/testing` imports.

New to the packages? [Getting started](docs/getting-started.md) walks through one purchase, and [Concepts](docs/concepts.md) explains the ideas they share. The [roadmap](ROADMAP.md) lists what is planned.

| Package                                       | Entry points   | Use                                                                                    |
| --------------------------------------------- | -------------- | -------------------------------------------------------------------------------------- |
| [util](packages/util/README.md)               | main, /testing | Inject a clock and add retry, deadlines and tracing to an operation.                   |
| [money](packages/money/README.md)             | main           | Parse amounts in minor units, round rational values and allocate line shares.          |
| [events](packages/events/README.md)           | main, /testing | Commit versioned records, command receipts, domain events and scheduled work together. |
| [catalog](packages/catalog/README.md)         | main, /testing | Resolve tenant-scoped variants in a batch.                                             |
| [promotion](packages/promotion/README.md)     | main           | Allocate fixed and percentage discounts by line.                                       |
| [tax](packages/tax/README.md)                 | main, /testing | Reconcile included and additional tax by component.                                    |
| [shipping](packages/shipping/README.md)       | main, /testing | Select a time-limited shipping offer.                                                  |
| [pricing](packages/pricing/README.md)         | main, /testing | Assemble an immutable quote from those providers.                                      |
| [cart](packages/cart/README.md)               | main           | Apply versioned bulk edits and lock a cart to its checkout.                            |
| [inventory](packages/inventory/README.md)     | main           | Reserve, expire, allocate and dispatch stock per location.                             |
| [payment](packages/payment/README.md)         | main, /testing | Recover tokenized authorizations, captures, voids and component refunds.               |
| [security](packages/security/README.md)       | main, /testing | Verify tenant-scoped HMAC deliveries through key rotation.                             |
| [fulfillment](packages/fulfillment/README.md) | main           | Validate shipment and digital grant transitions.                                       |
| [order](packages/order/README.md)             | main           | Archive quotes, dispatch stock and settle cancellations.                               |
| [checkout](packages/checkout/README.md)       | main           | Accept quotes, place orders and recover interrupted purchases.                         |

Use Node 24+ and pnpm 10.34.5. Run `pnpm install --frozen-lockfile`, then `pnpm check`, `pnpm coverage` and `pnpm size`. Docker runs the source matrix with `pnpm test:all`. Run `pnpm test:dist` with Chrome installed, followed by `pnpm test:dist:runtimes` to verify the packed consumer.

For a runnable persistence adapter, see [SQLite persistence](examples/sqlite/README.md). The [purchase-order credit example](examples/sqlite/README.md#reserve-purchase-order-credit-in-a-separate-erp-database) reserves credit against an external account limit. The [on-account placement example](examples/sqlite/README.md#place-a-purchase-order-on-account) uses that commitment to place a PO and allocate its stock. The [ERP dispatch export example](examples/post-purchase/dispatch-export.ts) forwards partial shipments to an application-supplied invoice receiver.

For the current integration points and the design for externally owned decisions, see [Who owns each decision](docs/design.md#who-owns-each-decision). The [design plan](docs/design.md) also covers package contracts and phase exit criteria.
