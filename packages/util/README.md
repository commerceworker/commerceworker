# @commerce-primitives/util

Import clocks, operations, errors and decorators from the main entry. The testing entry includes a manually advanced clock, a scripted operation, a bounded span sink and portable adapter checks. Depend on the workspace package with `workspace:*`.

```ts
import { ManualClock } from '@commerce-primitives/util/testing'

const clock = new ManualClock(100)
const wait = clock.sleep(5, new AbortController().signal)
clock.advance(5)
await wait
await clock.close()
```

TimedOperation bounds the caller's wait and counts unfinished calls against its concurrency limit. Only classify an adapter failure as transient when repeating the request is safe. Wrap a RetryingOperation inside a TimedOperation to impose a deadline across all retries. Closing a clock cancels its outstanding sleeps.
