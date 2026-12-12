# @commerceworker/payment

Use `PaymentService.execute(command, action, signal)` to authorize a positive order total, capture or void the full authorization, or refund units of original charge components. Use one payment ID per order and a distinct command key for each intended effect. Replay an identical command, including its original expected version, to recover its result. For a fresh command, use the current payment version.

The application supplies a tenant- and merchant-bound vault handle whose resolver it controls. The private attempt record holds that reference through recovery and clears it on terminal settlement. Limit access to that store. Audit facts and command receipts carry operation IDs, status and amounts. Return a challenge reference only through a private caller channel.

`PaymentProvider.submit` must atomically deduplicate a stable attempt ID and enforce the submission deadline. Its `lookup` must distinguish definitive absence from an unknown or pending outcome. The automatic submission window defaults to the shorter of 24 hours and the provider's declared retention. Each new attempt records its preparation time. On restart, recovery caps submission at the earlier of the recorded deadline and the preparation time plus the current provider retention. Beyond that cutoff, and for legacy attempts without a preparation time, recovery uses lookup only.

## Recovery

A worker pages the tenant's `payment_recovery` due queue and calls `reconcile(ctx, attemptId, signal, expectedAccount?)` for each attempt. A pending attempt is looked up and, when the processor confirms absence inside the submission window, submitted again with its original attempt ID. An attempt that stays open is due again after the recovery delay.

When a `missing` lookup starts after both the submission deadline and provider retention have passed, absence can never become conclusive. The service stops polling: it records an `attempt.parked` fact, removes the `payment_recovery` entry and adds a `payment_reconciliation` entry. It does the same when a processor operation ID is already claimed by a different attempt, and that call throws `ReconciliationRequiredError` (code `reconciliation`, retry class `reconcile`). A parked attempt can still settle if a later lookup returns a definitive outcome.

Settle a parked or otherwise stuck attempt with `resolve(command, attemptId, decision, signal)`, where `decision` is `{ outcome: 'succeeded', externalId }` or `{ outcome: 'failed' }`. Pass the attempt version you reviewed as `command.expected`; a concurrent change fails with `conflict`. The commit settles the payment as a processor outcome would, releases a failed refund's reserved units, clears both due entries and records an `attempt.manually_resolved` fact. Replaying the same command returns the same result.

## Authorization expiry

For an approved authorization, `reconcile` looks up the original attempt and records a confirmed expiry bound to that approval, moving the payment to `expired`. Any other answer leaves state unchanged and `reconcile` returns the recorded result without throwing: `pending`, `unknown`, a provider error or timeout, a reply that fails validation or names another approval, a concurrent capture or void, and a `missing` or `declined` answer that contradicts the approval. Checkout can therefore resume through a processor outage. The historical receipt stays stable.

A notification worker that needs to know the answer calls `observeExpiry(ctx, attemptId, signal, expectedAccount?)`. It returns `expired`, `closed` (captured or voided), `active`, `inconclusive` with a reason (`pending`, `unknown`, `busy` or `mismatch`), or `contradicted` (`missing` or `declined`). Retry an inconclusive answer later and escalate a contradiction. Expiry can also be observed during capture or void.

## Checkout and compensation

Checkout can include `prepareAuthorization` in a larger atomic commit and check it with `verifyPreparedAuthorization(command, action, prepared, deadline, signal, maxComponents?, retentionMs?, verifiedAt?)`. The check accepts exactly the two initial writes, their guards, their two audit facts and one recovery entry due by the deadline. Checkout passes the service’s `retentionMs` and the current clock reading. The absence cutoff must fall within retention of both verification and the initial recovery entry. Checkout supplies an earlier submission deadline and can persist a stop marker during cancellation with `prepareStopAuthorization`. A stopped attempt is never submitted. A lookup that starts at or after that deadline and finishes before the recorded cutoff resolves a still-pending attempt as failed when the processor confirms definitive absence. Recovery caps the recorded cutoff against the current provider retention and the stored preparation time. Older attempts without a preparation time remain eligible for definitive processor responses and merchant reconciliation. Absence alone cannot decline them. A previously reported challenge requires a definitive outcome.

`reverse` advances compensation one step (finish the active operation, void, or refund every unreturned unit) and returns the current payment. Reversal attempt IDs derive from the payment version and a command prefix. A pending reversal refund is recorded under a work entity in the same commit. The names default to `order_cancel`, `order_refund_work` and `order.refund_scheduled`. Set them with the constructor's fifth argument, `{ reversal: { commandPrefix, workKind, workFact } }`. Keep them fixed for a store, because recovery finds earlier work by these names.

## Refunds

Refunds reference original line, freight or tax component IDs. A refund is created directly in the `pending` state and holds units on each referenced component. Successful settlement advances cumulative entitlement, including rounding remainders. A definitive decline releases the reservation. Zero-minor entitlements settle locally. `decideRefund` also models `requested` and `cancelled`, but the service never persists them. Stored refund rows are decoded against a field allowlist.

## Payment states

`authorizing` moves to `authorized`, `requires_action` or `failed`. `requires_action` moves to `authorized` or `failed`, or stays in `requires_action` on another challenge; it never returns to `authorizing`. `authorized` moves to `capturing` or `voiding`, which settle to `captured` or `voided`, or return to `authorized` when the processor declines. `authorized`, `capturing` and `voiding` move to `expired` when the processor confirms the authorization lapsed unused.

## Limits

| Limit | Default | Notes |
|---|---|---|
| `components` | 909 | 101 merchandise and freight positions with up to eight taxes each. At most 10000. Exposed as `maxComponents`. |
| `snapshotBytes` | 131072 | Largest payment or attempt row admitted, in canonical JSON bytes. Must hold `components × 64 + 1024` bytes. A payment with long component IDs can still exceed it; admission then fails with `capacity`. |
| `providerTimeoutMs` | 5000 | Per provider call. |
| `concurrency` | 16 | Concurrent provider and store calls. |
| `retryWindowMs` | min(24 h, retention) | Automatic submission window. At most the provider's `retentionMs`. |
| `recoveryDelayMs` | 30000 | Delay before an open attempt is due again. At most 24 hours. |

Unknown limit keys throw `TypeError`; out-of-range or incoherent values throw `RangeError`. Command digests allow `components × 12 + 100` JSON items. Stored rows are decoded against a fixed ceiling of 10000 components, so lowering `components` does not make existing payments unreadable. Every method takes an `AbortSignal` and runs within the store's operation deadline.

## Testing

The testing entry exports `MemoryPaymentProcessor` and `testPaymentProvider(create, signal, { challenge? })`. The suite checks deadlines, deduplication, refusal of a changed request under one attempt ID, tenant and account scoping, cancellation, stable definitive outcomes, a concurrent capture and void, refund limits and, when given a challenging provider, a stable challenge. `MemoryPaymentProcessor` fixture controls are `confirm`, `expire` (the authorization lapses) and `answerLookups` (`pending` or `unknown`). With `forgetAfterRetention: true` it forgets a record once `retentionMs` has passed on its clock.

[Runnable recovery example](../../examples/financial/recover-charge.ts)
