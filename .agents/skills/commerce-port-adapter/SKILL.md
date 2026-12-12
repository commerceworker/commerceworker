---
name: commerce-port-adapter
description: Implement, wrap or verify a commerceworker provider port (catalog, pricing, tax, shipping, payment, webhook keys, clock, operation, trace sink) against its conformance suite from the package's /testing entry.
---

# Implement a provider port

**Use when** writing a new implementation of a port, adding a decorator such as retry, timeout or tracing, or changing a conformance suite. For `CommerceStore` and `EventReader`, use `commerce-store-conformance` instead.

**Prerequisites.** Run from the repository root with Node 24+ and workspace dependencies installed using `pnpm install --frozen-lockfile`.

1. Find the port and its suite. Each suite is exported from `packages/<name>/src/testing.ts` alongside an in-memory implementation under `packages/<name>/testing/`:

   | Suite | Memory implementation | Reference test |
   |---|---|---|
   | `testCatalogReader` | `MemoryCatalogReader` | `packages/catalog/test/contract.test.ts` |
   | `testPricingProvider` | `MemoryPriceBook` | `packages/pricing/test/contract.test.ts` |
   | `testTaxProvider` | `MemoryRateTable` | `packages/tax/test/contract.test.ts` |
   | `testShippingProvider` | `MemoryShippingTable` | `packages/shipping/test/contract.test.ts` |
   | `testPaymentProvider` | `MemoryPaymentProcessor` | `packages/payment/test/payment.test.ts` |
   | `testWebhookKeySource` | `MemoryWebhookKeys` | `packages/security/test/security.test.ts` |
   | `testClock`, `testOperation`, `testTraceSink` | `ManualClock`, `ScriptedOperation`, `MemoryTraceSink` | `packages/util/test/util.test.ts` |

2. Decide where the implementation lives. Code under `packages/*/src` may use only web-standard globals and may not wrap a vendor SDK or platform binding. An adapter for a real provider belongs in the application or an example, as `examples/sqlite/sqlite-store.ts` does for storage. Add a package subpath export only when the entry point pulls in something the main entry avoids.
3. Map provider failures to `CommerceError` codes from `packages/util/src/commerce-error.ts`. Use `transient` only for failures that are safe to retry. Never put a response body, token or provider message in an error: the `CommerceError` constructor reduces any `cause` to a frozen `{ code, retry }` pair, and a thrown value that is not a `CommerceError` is reported as `internal`. Retry classes: `transient` is `retry`; `conflict` is `reload`; `timeout`, `internal` and `reconciliation` are `reconcile`; everything else, including `capacity`, is `never`.
4. Add retry, timeouts or tracing by wrapping, not by editing the implementation. `RetryingOperation`, `TimedOperation` and `TracedOperation` in `@commerceworker/util` wrap any `Operation`. `TimedStore` in `@commerceworker/events` shows a full-port decorator.
5. Run the suite against the plain implementation and the wrapped one in the same test. `packages/tax/test/contract.test.ts` loops over `[false, true]` and wraps `MemoryRateTable` with `TracedOperation`. Table-shaped suites take a factory that receives fixture rows. `testPaymentProvider` takes `() => PaymentProvider`.
6. When changing a suite, prove it rejects a broken implementation. `packages/payment/test/payment.test.ts` wraps `MemoryPaymentProcessor` so a late submission takes effect but the reply is lost, then asserts `testPaymentProvider` rejects with `{ code: 'invalid' }`.

   ```sh
   node --test packages/<name>/test/*.test.ts
   pnpm check
   ```

**Verification.** The memory implementation, each decorated instance and the new implementation pass the same suite. A deliberately faulty wrapper fails it.

**Gotchas.** `RetryingOperation(inner, clock, policy)` takes `{ attempts, baseMs, maxMs }` (defaults 3, 100 ms, 1 s; attempts 1 to 10; a bare number sets attempts). It rebuilds every failure, including the clock's, as a fresh `CommerceError` from the allowlisted code (`operationError`), retries only the `retry` class with doubling delays, and reports any non-`CommerceError` as `internal`. `expectRefusal(call, signal, code?)` requires a `CommerceError` and checks its code when given, so a suite case can tell a refusal from a crash. `testWebhookKeySource` calls `create(rows, { candidates: 2 })`. Run `testClock` with `{ exact: false }` for a clock driven by real timers, which may fire a millisecond early. `FixtureTable` rejects fixtures above 10,000 records, 2,000 per tenant or 32 MiB. For payment, a submission whose `submitBefore` has passed must have no effect, and `lookup` must report it as `missing`, `declined` or `expired`. A `ManualClock` starts at 0 by default.
