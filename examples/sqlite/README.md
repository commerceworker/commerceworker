# SQLite persistence example

Run the following command from the workspace root on Node 24+ with a path to a dedicated database file. The example creates a cart, receives one unit of stock, and commits a cart lock and inventory reservation together. It closes the connection and reads both records back from disk.

```sh
node examples/sqlite/reserve-cart.ts ./commerce-demo.sqlite
```

The first run prints `{ cart: 'locked', cartVersion: 3, stockHeld: 1, reservation: 'held' }`. Running it again within the command replay window reuses the same command keys.

### Resume a paid checkout in another process

Run both commands from the workspace root with the same dedicated checkout file, within the five-minute quote lifetime.

```sh
node examples/sqlite/checkout.ts accept ./checkout-demo.sqlite
node examples/sqlite/checkout.ts recover ./checkout-demo.sqlite
```

The first process accepts a USD 1.29 quote. SQLite records the locked cart, stock hold, pending authorization and recovery work together. The second process reopens the file, reads the recovery queue, authorizes the payment with a simulated processor and places the order. Its output shows `checkout: completed`, `cart: converted`, `reservation: allocated`, `payment: authorized` and `order: placed`. Running recovery again after completion leaves the audit history unchanged.

Acceptance exits before contacting the processor. The CLI uses a process-local payment simulator for the recovery step. A live integration needs a provider that retains its attempt records across application restarts. The [recovery tests](node-test/checkout.test.ts) also cover a lost authorization response by keeping the simulated processor alive while replacing the service and database connection. [Checkout example](checkout.ts)

### Replay an ERP dispatch after process exit

Run `node --test examples/sqlite/node-test/dispatch-export.test.ts` from the workspace root on Node 24+. The test writes a paid dispatch to the commerce database. A child process records its shipment lines in a second SQLite file representing the ERP, then exits before acknowledging the shipment. A fresh process replays the same dispatch, verifies the stored lines and saves its checkpoint in a third file. A changed payload under the same tenant, order and fulfillment ID raises an idempotency conflict.

Use a dedicated progress database for each source feed and ERP destination. The checkpoint is scoped by tenant within that database. Each update compares the previously read cursor, so a slow worker cannot move progress backwards. The caller owns the database connections, file capacity and retention. Keep the receiving system’s unique shipment record for the full replay horizon. [SQLite receiver and checkpoint](dispatch-export.ts) · [Process restart test](node-test/dispatch-export.test.ts)

### Reserve purchase-order credit in a separate ERP database

Run `node --test examples/sqlite/node-test/credit-authority.test.ts` from the workspace root on Node 24+. The example submits two USD 70 purchase orders against a USD 100 Net 30 account, then loses the approved response. After reopening both databases, commerce looks up the original decision. The authority has USD 30 available until the commitment is released. Replaying the release restores credit only once.

Once the local request exists, a cancellation worker can derive its ID with `creditRequestId` and call `cancelCredit`. Commerce records the release intent in the tenant’s `credit_release` queue before calling the ERP. If the response is lost, another worker can read that queue and repeat the release. If cancellation reaches the ERP first, the ERP records a released decision for that request ID so a delayed reservation cannot debit the account. The fixture exercises both arrival orders.

The application supplies the trusted tenant, buying account, PO revision and accepted quote. The demo authority retains commitments until explicit release and verifies currency and payment terms against the ERP account. This example covers reservation, recovery and release. The placement example below consumes the approval. Invoice settlement remains a separate integration step. [Test and fixture](node-test/credit-authority.test.ts)

### Place a purchase order on account

Run `node --test examples/sqlite/node-test/on-account-order.test.ts`. The application supplies an accepted quote, the PO terms, and an inventory hold whose reservation and checkout IDs both equal `creditRequestId` for that tenant, account and PO. On approval, commerce writes the `on_account_order` record with the archived quote, marks the credit request as applied, and allocates the exact held quantities in one commit. The store checks both the quote and stock deadlines at commit time.

The app owns retries and retains the accepted quote and PO terms for replay. After a lost approval, replay looks up the existing commitment. After a lost placement reply, the stored order identifies the completed purchase even after the receipt expires. A cancellation that wins before placement releases credit and stock. Once the order is placed, the credit-request cancellation worker rejects release. The integration assumes the ERP honors the commitment until the app releases or settles it. Physical shipments can now use the dispatch example below. Posting an invoice and settling receivables remain application responsibilities. [Placement implementation](../post-purchase/place-on-account.ts) · [Recovery tests](node-test/on-account-order.test.ts)

### Dispatch physical goods on account

Use a stable fulfillment ID for each shipment of a placed PO. Dispatch looks up the original ERP commitment, matches it against the order, and asks inventory to consume the specified line and location quantities. The stock changes, durable shipment record and dispatch event commit together. Replay with the same ID and slices returns the prior success, including after general receipts expire. Reusing the ID with different quantities conflicts. The ERP commitment must remain binding until the application releases or settles it. [On-account dispatch](../post-purchase/dispatch-on-account.ts)

The dispatch exporter forwards the commitment digest and actual shipped slices to the ERP. Its SQLite receiver keeps PO shipment inputs in `po_invoice_shipments`, separate from prepaid shipment identities. The example leaves the credit balance reserved for subsequent invoicing. Run `node --test --test-name-pattern='partial dispatch' examples/sqlite/node-test/on-account-order.test.ts` to exercise two shipments, competing dispatches for the final units and a lost ERP acknowledgement.

### Record ERP invoices for shipments on one PO

After authenticating the ERP and resolving its tenant, pass its issuer ID, invoice ID, commerce order ID, fulfillment IDs and posted total to `confirmInvoice`. Each invoice covers one or more whole shipments on the same physical PO. Apply confirmations in billing order. Commerce verifies the shipment quantities and currency against the archived quote.

For each line, multiply its discounted net amount plus additional tax by the cumulative billed quantity, divide by the ordered quantity and round down to whole minor units. The current invoice gets the increase since the preceding confirmation. The invoice that completes the order also gets the freight charge and its additional tax. For example, two separately shipped units with a combined line payable of $2.39 and $0.11 freight including tax produce invoices of $1.19 and $1.31.

Confirmation records the invoice and advances billed quantities atomically. Resend the same confirmation after a lost acknowledgement, even after later invoices post. Reusing an invoice ID with changed details or billing the same shipment twice raises an idempotency conflict. The ERP continues to own receivables and available credit. [Confirmation example](../post-purchase/confirm-invoice.ts) · [SQLite restart test](node-test/partial-invoice.test.ts)

### Connect the services

Open a `SqliteCommerceStore` for the application and pass it as the `store` argument when constructing services. All services involved in checkout must write to the same database. Use a system clock for service deadlines. The adapter checks validity against SQLite’s wall clock after acquiring the writer lock and again just before committing. Close the services before closing their shared store. See the [cart and reservation example](reserve-cart.ts) and [full checkout service wiring](../checkout/purchase.ts).

### What survives restart

| Table | Purpose |
|---|---|
| `commerce_entities` | Tenant-scoped versioned snapshots, including carts, stock, payment attempts and orders. |
| `commerce_events` | Append-only domain events with stable IDs and a per-tenant sequence. Use `read` with the last processed checkpoint to continue consuming them. |
| `commerce_receipts` | Command results and digests. A retry with the same tenant, operation key and digest recovers the original result within the replay window. |
| `commerce_due` | Scheduled work, indexed by tenant, queue, deadline and entity key. A worker calls `due` or the service’s recovery method to advance it. |

`commit` takes the SQLite writer lock with `BEGIN IMMEDIATE`, checks for a replay, validates every expected version and publishes all four kinds of change in one transaction. A stale version raises `VersionConflictError`. SQLite lock contention returns a typed `transient` error immediately so the application can retry the same command within its deadline. The credit authority, shipment receiver and export checkpoint map SQLite failures the same way: lock contention is `transient`, a full database is `capacity`, and any other database failure is `internal`. Reads decode every stored snapshot, receipt and event and check it against the row's tenant, key, version or sequence. A row that fails the check raises `invalid` instead of being returned. [Error mapping](sqlite-errors.ts) · [Row decoding](stored-rows.ts)

This example uses synchronous local file I/O and SQLite’s single writer. An abort signal is checked before work and before a new commit. A running synchronous database call occupies the Node thread until it returns. The application owns filesystem access to private payment-attempt records, storage capacity, schema migrations and backups. The adapter defaults to a 1 MiB change set, 128 KiB snapshot, 8 KiB event, 200-row page, seven-day receipt window and 262,144 database pages. Journal files need additional disk space.

Run `node --test 'examples/sqlite/node-test/*.test.ts'` to exercise the store and event-reader contracts, lock contention, rollback, tenant isolation, receipt expiry and replay after a writer process exits without returning its receipt.

### Cancel a placed PO before its first shipment

Call `cancelOnAccount` with the placed order ID. Commerce checks that every stock slice is undispatched, releases the allocation, marks the order as cancelling and adds a `purchase_order_cancellation` queue entry in one commit. A competing dispatch that commits first makes the cancellation fail and keeps the credit committed. Once cancellation wins, dispatch is closed.

A worker reads the queue for its tenant and calls the same function with each entry’s ID. The ERP must support replaying a release for the same order and commitment digest. After a matching release acknowledgement, commerce marks the order cancelled and clears the entry together. Replaying placement still acknowledges the original purchase. [Cancellation implementation](../post-purchase/cancel-on-account.ts) · [Commit race and recovery tests](node-test/on-account-order.test.ts)
