---
name: commerce-webhook-security
description: Change or test commerceworker inbound webhook verification, signing-key rotation, duplicate delivery handling or secret-leak canary tests in the security package and financial examples.
---

# Verify and deduplicate an inbound webhook

**Use when** changing `WebhookVerifier`, the signature envelope, a `WebhookKeySource`, or how an application records a verified delivery. Payment attempt recovery after the delivery is in `commerce-payment-recovery`.

**Prerequisites.** Run from the repository root with Node 24+ and workspace dependencies installed using `pnpm install --frozen-lockfile`.

1. Read `packages/security/src/envelope.ts` and `packages/security/src/webhook-verifier.ts`. The header has the form `v=v1,id=<deliveryId>,kid=<keyId>,ts=<seconds>,mac=<hex>`. The MAC is HMAC over `signedBytes(tenant, endpoint, fields, body)`, so a delivery is bound to its tenant and endpoint.
2. Keep verification fail-closed. Every failure, including a key source that throws, surfaces as `VerificationError` with code `verification`. A key is valid on `[from, until)` in seconds, and both the delivery timestamp and the current time must fall inside it. The defaults are `bodyBytes` 262144, `candidates` 2, `skewSeconds` 300, `timeoutMs` 5000 and `concurrency` 16.
3. Keep verification and deduplication separate. Verification proves origin. `acceptDelivery` in `examples/financial/webhook.ts` then derives a job ID from tenant, endpoint and delivery ID, and commits the delivery once with a `financial_webhooks` due entry. A second delivery with the same ID and digest returns the same job. A changed body or account under the same ID raises `IdempotencyConflictError`.
4. Test rotation by registering two keys under one key ID with overlapping windows, advancing a `ManualClock` past the first key's `until`, and replaying the same delivery signed with the second key. It must return the original job ID. `examples/financial/recover-charge.ts` combines a lost processor reply, a restart, rotation and a duplicate delivery.
5. Add a canary for every new failure path. Put a marker in the secret or failing dependency and assert it never appears in the serialized error or in stored events: `packages/security/test/security.test.ts` uses `CANARY`, and `packages/payment/test/payment.test.ts` uses `vm_CANARY`.

   ```sh
   node --test packages/security/test/security.test.ts
   node --test examples/financial/test/recovery.test.ts
   ```

**Verification.** A tampered body, a wrong tenant or endpoint, an expired or future key, excess clock skew and an oversized body all fail with `verification`. A rotated duplicate ends in one financial effect. No canary appears in errors or events.

**Gotchas.** Verify the raw bytes as received. Re-serializing parsed JSON changes the MAC input. More than `candidates` key rows for one key ID fail verification, so a rotation may overlap at most two keys under one ID by default. `MemoryWebhookKeys` must pass `testWebhookKeySource`, like any other key source.
