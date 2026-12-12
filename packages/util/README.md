# @commerceworker/util

Import clocks, operations, errors and decorators from the main entry. The testing entry includes a manually advanced clock, a scripted operation, a bounded span sink and portable adapter checks. Depend on the workspace package with `workspace:*`.

```ts
import { ManualClock } from '@commerceworker/util/testing'

const clock = new ManualClock(100)
const wait = clock.sleep(5, new AbortController().signal)
clock.advance(5)
await wait
await clock.close()
```

TimedOperation bounds the caller's wait and counts unfinished calls against its concurrency limit. It acquires its deadline timer before starting the inner call, so a full or closed clock refuses the call before any effect. Once the inner call has started, a deadline that ends or fails is reported as `timeout`: the outcome is unknown and must be reconciled. Only classify an adapter failure as transient when repeating the request is safe. Wrap a RetryingOperation inside a TimedOperation to impose a deadline across all retries. Closing a clock cancels its outstanding sleeps.

RetryingOperation takes a policy: `{ attempts, baseMs, maxMs }` with defaults 3, 100 and 1,000. Attempts are capped at 10. It retries only errors whose retry class is `retry` (`transient`).

## Errors

Every error is a `CommerceError` with a stable `code` and a `retry` class:

| Retry class | Codes | Meaning |
|---|---|---|
| `retry` | `transient` | Safe to repeat within limits. |
| `reload` | `conflict` | Reread the current version, then decide again. |
| `reconcile` | `timeout`, `internal`, `reconciliation` | The outcome is unknown, or automatic recovery has stopped. Look it up, or have a merchant resolve it, before repeating a write. |
| `never` | all others | Repeating the same request fails the same way. |

`internal` covers any thrown value that is not a `CommerceError`, such as an adapter bug or network failure. An error's `cause` keeps only the code and retry class of the original failure, never its message. `safeDiagnostic(error)` returns the same `{ code, retry }` pair.

Use `identifier`, `context`, `natural`, `fields` and `requireValid` to validate untrusted input: they throw `CommerceError('invalid')`. `id` and `integer` throw `TypeError` and `RangeError`, and are meant for constructor options and constants.

Operation decorators check cancellation again before returning a successful result. They rebuild adapter failures from their diagnostic codes. `TimedOperation` (fifth argument), `RetryingOperation` (fourth) and `TracedOperation` (third) take an optional `ErrorMapper` for trusted domain operations whose callers rely on a more specific error class, such as `VersionConflictError`; pass `(e) => e instanceof CommerceError ? e : operationError(e)` to keep them. A mapper that throws or returns anything but a CommerceError falls back to the code-only rebuild.
