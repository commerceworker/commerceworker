---
name: commerce-crash-recovery-tests
description: Write commerceworker race, crash and restart tests that inject faults before and after each local commit or external effect and prove one economic effect, for cart, inventory, order, fulfillment, checkout or payment services.
---

# Test a crash or race boundary

**Use when** a change adds a commit, an external call, a due-queue entry or an expiry to a service, or when a test must show that a retry after a crash cannot repeat an effect. For payment attempt recovery rules, also read `commerce-payment-recovery`.

**Prerequisites.** Run from the repository root with Node 24+ and workspace dependencies installed using `pnpm install --frozen-lockfile`.

1. List the boundaries in the operation under test: every `commit` on the `CommerceStore` and every call to an external port. Each boundary needs two cases: failure just before it, and success followed by a lost reply.
2. Inject faults by wrapping the dependency, not by editing the service. A store wrapper delegates `load`, `receipt` and `due` and intercepts `commit`, as in `examples/financial/test/recovery.test.ts`. A provider wrapper calls the real implementation and then throws to simulate a lost reply, as in `examples/sqlite/node-test/checkout.test.ts`.
3. Restart by building a new service over the same store and the same provider, then replay the original command key. `packages/inventory/test/inventory.test.ts` does this with `new InventoryService(store, clock)`. For SQLite, reopen the database file. Keep the simulated provider: it holds the external evidence.
4. Make races explicit. Run competing commands with `Promise.allSettled` and count the fulfilled results. To force an interleaving, hold both callers at a `Promise.withResolvers()` gate with a timeout that releases it. Use `ManualClock.advance()` for expiry, and `MemoryCommerceStore`'s `replayMs` limit to expire command receipts.
5. Assert outcomes, not just return values: the number of provider effects, entity versions from `store.load`, events from `store.read`, items left in `store.due`, released holds, and an `idempotency` rejection when a command key is replayed with a changed request.

   ```sh
   node --test <changed test file>
   pnpm coverage
   ```

**Verification.** Each injected fault ends in one economic effect, ordered events, no leaked holds and an empty due queue after recovery. Replaying a completed command returns the original receipt. `pnpm coverage` stays at 95% lines, 90% branches and 90% functions.

**Gotchas.** A sleeper on `ManualClock` wakes only when the test calls `advance`, so a test that awaits a sleep without advancing hangs. Two separate `MemoryCommerceStore` instances cannot race: share one instance. Count provider effects separately from calls, because a provider may receive a deduplicated retry. Tests that need `SystemClock`, such as the SQLite gate test, must clear their timeout in `t.after`.
