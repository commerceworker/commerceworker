# @commerce-primitives/payment

Use `PaymentService.execute(command, action, signal)` to authorize a positive order total, capture or void the full authorization, or refund units of original charge components. Use one payment ID per order and a distinct command key for each intended effect. Replay an identical command, including its original expected version, to recover its result. For a fresh command, use the current payment version.

The application supplies a tenant- and merchant-bound vault handle whose resolver it controls. The private attempt record holds that reference through recovery and clears it on terminal settlement. Limit access to that store. Audit facts and command receipts carry operation IDs, status and amounts. Return a challenge reference only through a private caller channel.

`PaymentProvider.submit` must atomically deduplicate a stable attempt ID and enforce the submission deadline. Its `lookup` must distinguish definitive absence from an unknown or pending outcome. The automatic submission window defaults to the shorter of 24 hours and the provider's declared retention. Beyond that window recovery uses lookup only. A worker should page the tenant's `payment_recovery` due queue and call `reconcile` for each attempt. Persistent uncertainty needs merchant reconciliation. On reconciliation, a confirmed expiry bound to the original authorization closes an unused approval. The historical receipt stays stable. Expiry can also be observed during capture or void.

Checkout can include `prepareAuthorization` in a larger atomic commit. It supplies an earlier submission deadline and can persist a stop marker during cancellation. A lookup that starts after that deadline and finishes within guaranteed retention can resolve a still-pending attempt when the processor confirms definitive absence. A previously reported challenge requires a definitive outcome. `reverse` advances a void or refund and returns the current payment for the next recovery step.

Refunds reference original line, freight or tax component IDs. A pending refund holds units on each referenced component. Successful settlement advances cumulative entitlement, including rounding remainders. A definitive decline releases the reservation. Zero-minor entitlements settle locally.

The default component limit is 200, provider deadline is 5 seconds, concurrency is 16 and pending work is scheduled again after 30 seconds. Override these in the constructor. The testing entry exports `MemoryPaymentProcessor` and `testPaymentProvider`.

[Runnable recovery example](../../examples/financial/recover-charge.ts)
