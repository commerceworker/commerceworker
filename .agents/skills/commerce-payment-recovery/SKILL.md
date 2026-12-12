---
name: commerce-payment-recovery
description: Diagnose or change interrupted payment attempts and checkout compensation in commerceworker when processor evidence is delayed, missing, or ambiguous.
---

# Recover an interrupted payment

**Use when** changing submission, reconciliation, or compensation across a failure boundary. For ordinary checkout transition rules, start with `packages/checkout/test/lifecycle.test.ts`. Live processor operations are outside this workflow.

**Prerequisites.** Run from the repository root with Node 24+ and workspace dependencies installed using `pnpm install --frozen-lockfile`. The tests use a simulated processor. The SQLite suite needs a writable temporary directory.

1. Identify the last committed decision. Trace the attempt in `packages/payment/src/payment-service.ts` and, for checkout, the cart, hold and due work in `packages/checkout/src/checkout-service.ts`. Record the original attempt ID (`lookup.attemptId`), the local result (`result.status`), the stop marker (`stopped`), the submission deadline (`submitBefore`) and the cutoff for trusting a `missing` lookup (`missingUntil`). `CheckoutService.recover` reports a checkout that fails to resume in the page's `failures` list instead of throwing, so check that list as well as `items`. A failing checkout backs off and parks after `maxFailures`; read its state with `CheckoutService.recoveryStatus`. A receipt answers what the command returned. Provider lookup answers what happened externally.
2. Apply the lookup table under “When a payment attempt can be submitted again” in `docs/design.md`. A timely definitive absence permits submission with the original attempt ID only while the attempt is pending and submission is enabled. Check outcome identity and amounts against `packages/payment/src/provider.ts`. Keep uncertain outcomes recoverable. An attempt that can never become conclusive (a `missing` lookup after the deadline and retention, or a processor operation ID already claimed by another attempt) is parked: it records `attempt.parked`, leaves the `payment_recovery` queue and joins `payment_reconciliation`. The call throws `ReconciliationRequiredError` (code `reconciliation`); checkout and order cancellation recovery park the item at once on that code. A merchant settles it with `PaymentService.resolve`.
3. Reproduce the failed boundary. For a lost response after an external effect, retain the simulated processor while reopening storage and rebuilding services. For cancellation or expiry, inspect the cart lock, stock holds and void or refund alongside the checkout status. Use the clock and crash fixtures in the tests below.
4. Run the relevant suites from the root.

   ```sh
   node --test packages/payment/test/payment.test.ts packages/payment/test/recovery.test.ts
   node --test examples/checkout/test/checkout.test.ts
   node --test examples/sqlite/node-test/checkout.test.ts
   ```

**Verification.** Assert the number of provider effects and the recovered local state. For a lost approval response, verify the existing authorization is adopted. For concurrent submissions, distinguish calls from effects: the provider may receive the original attempt ID twice and must deduplicate it. Replay after completed recovery should preserve audit history.

**Gotchas.** For a pending checkout authorization, definitive absence after the deadline can settle the attempt only if lookup started at or after the deadline and finished before its recorded cutoff. Absence after retention is inconclusive: the attempt parks for manual resolution rather than failing. An outstanding challenge needs a definitive outcome. Resetting the simulated processor during a lost-response test destroys the evidence needed to distinguish these cases.
