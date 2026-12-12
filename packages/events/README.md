# @commerceworker/events

Declare a workspace dependency on `@commerceworker/events` with `workspace:*`. Implement CommerceStore and EventReader over the same tenant-local transaction boundary. Run the contract with a factory that opens a fresh, isolated backend for each case.

```ts
import { ManualClock } from '@commerceworker/util/testing'
import { MemoryCommerceStore, testCommerceStore } from '@commerceworker/events/testing'

await testCommerceStore(async (_signal, limits) => {
  const clock = new ManualClock()
  const store = new MemoryCommerceStore(clock, limits)
  return {
    first: store,
    second: store,
    reader: store,
    now: () => clock.now(),
    advance: (ms) => clock.advance(ms),
    advanceDuringCommit: (ms) => clock.advanceAfterNextRead(ms),
    close: (signal) => store.close(signal),
  }
}, new AbortController().signal)
```

The factory receives the limits a case needs: `page` (largest `due` and `read` limit), `replayMs` (receipt replay window), `snapshotBytes` and `depth` (deepest nesting of each stored value, fact payload or result, counted from that value, not from the change envelope). The fixture returns two clients sharing the backend (`first`, `second`), an event `reader`, the store's own clock (`now`, `advance`, and `advanceDuringCommit`, which advances time after the commit’s first clock read) and an idempotent `close`. The suite covers pre-abort and abort during a pending call on every method, capacity rollback, per-value depth, defensive copies, close, envelope validation, tenant isolation of state, receipts, due entries and cursors, bounded catch-up, receipt expiry and the exact `[validFrom, validUntil)` edges. Each failure names its case.

Each commit compares all expected versions and writes the resulting snapshots, events, due markers and replay receipt together. Compute commandDigest from validated business input. It accepts JSON with safe integer numbers and bounded depth, item count and encoded byte length. Encode money as strings. Domain codecs must allowlist payload fields before committing. The generic store preserves those payloads.

The event reader's next cursor pages through existing events. Persist checkpoint after processing a page to resume polling across later commits. An event ID is unique in the memory store's lifetime. The memory adapter is process-local. A durable backend must preserve receipt and event identity across restarts.

The [SQLite example](../../examples/sqlite/README.md) implements both ports with a local file and Node’s built-in driver. It demonstrates a cross-entity commit and recovery of the original receipt after restart.

Domain services can stage disjoint tenant-bound mutations with mergeMutations. Their combined validity interval is the intersection of the component intervals. runCommand computes the command digest, checks for replay and recovers a committed receipt after a lost reply. TimedStore wraps an injected adapter with a bounded wait and sanitized errors. Its withinDeadline method shares a deadline across nested steps of one invocation. TimedEventReader does the same for an EventReader. Adapter errors are rebuilt from their diagnostic codes, preserving the conflict, idempotency, capacity and abort error classes. Any failure that is not a CommerceError becomes `internal` on a read and `timeout` on commit, because the commit may have been applied: look up its receipt before retrying.

The memory store defaults to 65,536 JSON nodes per complete transaction envelope, including repeated guards, snapshots, receipts and audit facts. Override this with the items constructor option. The 1 MiB commit, 128 KiB snapshot and 8 KiB event byte limits still apply. commandDigest retains its default of 2,048 nodes per business input.

The depth limit (default 12) applies to each write value, fact payload and the result, counted from that object, not from the envelope. Canonical JSON rejects the keys `__proto__`, `constructor` and `prototype` with `invalid`. A `due` or `read` limit outside 1 to `page` is `invalid`. Every runtime input error is a CommerceError, never a TypeError or RangeError.

The memory store constructor throws RangeError for an unknown limit key, a value outside its ceiling, or an incoherent combination: `tenantRecords > records`, `commitBytes > bytes`, `snapshotBytes` or `factBytes > commitBytes`, and `entities` or `facts > items`. When the global record or byte limit is reached, a commit first removes up to `sweep` (default 256) expired receipts from other tenants before refusing with `capacity`.
