---
name: commerce-store-conformance
description: Implement or verify a commerceworker CommerceStore or EventReader adapter when atomic commits, receipt replay, concurrency, or event pagination changes.
---

# Verify a store implementation

**Use when** changing storage behavior shared by commerce services or testing a new implementation of either port. Schema migrations, backups and service-level payment reconciliation have separate owners.

**Prerequisites.** Run from the repository root with Node 24+ and workspace dependencies installed using `pnpm install --frozen-lockfile`. The SQLite tests use Node's built-in SQLite and create temporary files. They need a writable temporary directory.

1. Trace the port in `packages/events/src/index.ts` and read its executable contract in `packages/events/src/testing.ts`. Follow `packages/events/test/events.test.ts` for an in-memory or decorated implementation. For persistence, follow the fixture in `examples/sqlite/node-test/store.test.ts`: two independently opened connections share one temporary database.
2. Exercise `testCommerceStore(factory, signal)` through `@commerceworker/events/testing`. The factory is called once per case with `(signal, limits)` and must open a fresh backend configured with those limits: `page`, `replayMs`, `snapshotBytes` and `depth` (counted from each stored value, payload or result, not from the change envelope). It returns `{ first, second, reader, now, advance, advanceDuringCommit, close }`: two clients and a reader observing the same data, the store's own clock, and an idempotent close. `advanceDuringCommit(ms)` moves time after the next commit first reads the clock and before it publishes, so the suite can prove publication rechecks `validUntil`; with `ManualClock`, implement it with `clock.advanceAfterNextRead(ms)`. Confirm that receipt lookup precedes version and expiry checks. Replaying the original key and digest returns the original receipt. Reusing the key with a changed digest produces an idempotency conflict. A new commit outside its `validFrom`/`validUntil` window fails with code `expired` and leaves no record version, receipt, event or due-queue change, while replaying a commit that already succeeded still returns its original receipt.
3. For changes to commit behavior, test a stale dependency or a late failure. Compare records, receipts, events and due entries before and after. For durability, close and reopen after a successful commit whose caller missed the reply, then replay the exact command.
4. Exercise `testEventReader` for reader implementations. Seed at least two events under the test tenant, or reuse the fixture populated by the store contract as the SQLite test does. Test paging and polling across the last page when changing cursors.
5. Run the reference suites and the test for the implementation under change.

   ```sh
   node --test packages/events/test/events.test.ts
   node --test examples/sqlite/node-test/store.test.ts
   ```

**Verification.** Competing writes under different command keys against the same expected version yield one winner. Concurrent identical commands recover the same receipt and event IDs. A failed guard leaves all transaction outputs intact. A reader sees only its tenant's ordered events.

**Gotchas.** Two separate in-memory databases cannot test competing writers. Open two clients on the same backing store. When the event page has no next page, retain its checkpoint after processing so a later poll resumes from that position. For SQLite contention, distinguish a transient writer-lock failure from a stale-version conflict when asserting the result. A store that rejects an unknown limit key must still accept every key the suite passes; a store that counts depth from the change root instead of each value fails the depth case.
