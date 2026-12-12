# Concepts

The packages share a handful of ideas: how a write is identified, where state lives, how interrupted work resumes and what an error tells you to do. This page explains them once, so the package READMEs can stay short. For the full contracts, see the [design document](design.md).

## Tenants and context

Every call carries a `Context` with a `tenant` and a `correlation` ID. The tenant partitions all state: a store keeps each tenant's records, events and due queues apart, and no call can read or change another tenant's data. The correlation ID ties a request's events together in the audit trail. It is not part of a write's identity, so retrying a write under a new correlation ID is still the same write.

## Commands

Every write is a `Command`: a context, a `key` and the `expected` version of the record it changes.

- **The key makes a write idempotent.** The first time a key is used, the store saves a receipt of the result in the same commit as the change. Sending the same key with the same input again returns that receipt, even if the reply to the first call was lost. Sending the same key with different input fails with `idempotency` and changes nothing. Choose one key per intended effect, for example one per button press, not one per HTTP retry.
- **The expected version prevents lost updates.** A record starts at version 0 and each change adds one. If the record is no longer at the version you sent, the write fails with `conflict`. Reload the record, decide again and send a new command.

The store checks for a receipt before it checks the version, so a replay succeeds even after later writes have moved the record on.

## The store

`CommerceStore` holds all durable state. Each service turns a command into one change set, and the store commits it atomically: the version checks, the new snapshots, the audit events, changes to due queues and the replay receipt are all written, or none are. A purchase that locks a cart and holds stock for every line does it in one commit, so a shortage leaves nothing half-held.

Services keep no business state in memory: it all lives in the store. Any number of instances, in any number of processes, can share one store; the version checks decide which concurrent write wins.

`MemoryCommerceStore` from `@commerceworker/events/testing` is the store for tests and examples. A production app implements the `CommerceStore` and `EventReader` ports over its own database and runs `testCommerceStore` from the same entry point to prove the implementation. The [SQLite example](../examples/sqlite/README.md) is a complete implementation.

## Ports

Anything outside the packages reaches them through a small interface that the app passes in: the store, the catalog, price book, shipping and tax tables, the payment processor and the clock. Each package's `/testing` entry point ships an in-memory implementation and, for ports with rules an implementation must follow, a conformance suite. Packages call nothing else: no network, file system or global clock. That is why the same code runs on Node, Deno, Bun, Cloudflare Workers and in browsers.

## Recovery

Some work cannot finish inside one call: a payment processor times out, a process crashes between steps, or a hold expires. The packages handle this the same way everywhere.

1. Before an external call, the service saves what it is about to do, with a stable ID, and adds the record to a due queue.
2. When the call returns, the service saves the outcome and removes or reschedules the due entry.
3. A worker you run on a schedule pages the due queue and finishes each item. Running the same step twice is safe: stable IDs and version checks make the second attempt a no-op.

| Work | Call it with |
| --- | --- |
| Expired carts | `CartService.expire` |
| Expired stock holds | `InventoryService.expire` |
| Interrupted checkouts | `CheckoutService.recover` |
| Open payment attempts | `PaymentService.reconcile`, for each item in the `payment_recovery` queue |
| Order cancellations | `OrderCancellationWorker.run` |

A recovery page reports items that failed alongside those that succeeded, and keeps going. A failing item is retried later, with a growing delay. After a bounded number of consecutive failures it is **parked**: it leaves the due queue and is recorded for a person to resolve, so one stuck item cannot keep a worker busy forever. `PaymentService.resolve` settles a parked payment attempt once a merchant has checked the processor.

## Errors

Every error a package throws at runtime is a `CommerceError` with a `code` and a `retry` class. The retry class tells you what to do next:

| `retry` | Codes | What to do |
| --- | --- | --- |
| `retry` | `transient` | Send the same command again, within your deadline. |
| `reload` | `conflict` | Reload the current version, decide again, then send a new command. |
| `reconcile` | `timeout`, `internal`, `reconciliation` | The outcome is unknown, or automatic recovery has given up. Look up the original operation, or have a merchant resolve it, before acting again. |
| `never` | `invalid`, `capacity`, `verification`, `insufficient_stock`, `idempotency`, `expired`, `closed`, `currency`, `aborted` | Sending the same input again will fail the same way. |

An error never contains secrets, tokens or a provider's response body. When it wraps another error, the `cause` keeps only that error's code and retry class. Anything thrown that is not a `CommerceError`, such as a bug in an adapter, is reported as `internal`, because its effect is unknown.

Mistakes in constructor options are different: they throw `TypeError` or `RangeError` when the object is created, so a service that exists is correctly configured.

## Limits and cancellation

Everything that reads or holds data has a limit in bytes, items or time, and every limit has a default you can change. A request over a limit fails with `invalid` or `capacity` before any effect. Each package README lists its limits and their defaults.

Every async method takes an `AbortSignal`. Aborting a call rejects it with `aborted`. A write that was aborted either committed completely or not at all; replay the command to find out which.

## Closing

Services that hold timers or buffers have `close()` and support `await using`. A service borrows the store, processor and clock you pass in and never closes them, so close services first and the shared dependencies last.
