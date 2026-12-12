# @commerce-primitives/events

Declare a workspace dependency on `@commerce-primitives/events` with `workspace:*`. Implement CommerceStore and EventReader over the same tenant-local transaction boundary. Run the contract with two clients that share a fresh backend.

```ts
import { ManualClock } from '@commerce-primitives/util/testing'
import { MemoryCommerceStore, testCommerceStore } from '@commerce-primitives/events/testing'

const clock = new ManualClock()
const store = new MemoryCommerceStore(clock)
try {
  await testCommerceStore(async () => ({ first: store, second: store, reader: store }),
    new AbortController().signal)
} finally {
  await store.close()
  await clock.close()
}
```

Each commit compares all expected versions and writes the resulting snapshots, events, due markers and replay receipt together. Compute commandDigest from validated business input. It accepts JSON with safe integer numbers and bounded depth, item count and encoded byte length. Encode money as strings. Domain codecs must allowlist payload fields before committing. The generic store preserves those payloads.

The event reader's next cursor pages through existing events. Persist checkpoint after processing a page to resume polling across later commits. An event ID is unique in the memory store's lifetime. The memory adapter is process-local. A durable backend must preserve receipt and event identity across restarts.

The [SQLite example](../../examples/sqlite/README.md) implements both ports with a local file and Node’s built-in driver. It demonstrates a cross-entity commit and recovery of the original receipt after restart.

Domain services can stage disjoint tenant-bound mutations with mergeMutations. Their combined validity interval is the intersection of the component intervals. runCommand computes the command digest, checks for replay and recovers a committed receipt after a lost reply. TimedStore wraps an injected adapter with a bounded wait and sanitized errors. Its withinDeadline method shares a deadline across nested steps of one invocation.

The memory store defaults to 65,536 JSON nodes per complete transaction envelope, including repeated guards, snapshots, receipts and audit facts. Override this with the items constructor option. The 1 MiB commit, 128 KiB snapshot and 8 KiB event byte limits still apply. commandDigest retains its default of 2,048 nodes per business input.
