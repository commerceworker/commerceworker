# @commerce-primitives/security

Use `WebhookVerifier.verify(ctx, endpoint, rawBody, signatureFields(header), signal)` for senders implementing the v1 envelope. Resolve tenant, endpoint and account from trusted application configuration. Bound the incoming stream before buffering it. Verify the exact transmitted bytes before parsing JSON.

The header contains five comma-separated fields, for example `v=v1,id=delivery,kid=rotation,ts=100,mac=<64 lowercase hex digits>`. Timestamp is canonical decimal Unix seconds. HMAC-SHA-256 covers seven fields in order: version, tenant, endpoint, delivery ID, key ID, timestamp and raw body. Prefix each field with its unsigned 32-bit big-endian byte length. Text fields use UTF-8. Use a key of at least 256 bits. Both signature time and verification time must fall inside the key's half-open validity interval.

Defaults are 256 KiB per body, 2 candidate keys, 300 seconds of clock skew, 16 concurrent verifications and a 5-second deadline. Header parsing accepts at most 2 KiB. During rotation, provision overlapping scoped keys through `WebhookKeySource`. Each read of the verified delivery’s `body` returns a fresh copy of the authenticated bytes. Read it once per handler to avoid repeated allocations. The delivery’s `digest` is the SHA-256 digest of those bytes. Application storage owns durable delivery deduplication and processing. For a vendor with a different signing format, use its protocol at ingress.

The testing entry exports `MemoryWebhookKeys` and `testWebhookKeySource`. The [delivery example](../../examples/financial/webhook.ts) records authenticated delivery IDs and reconciles the corresponding processor attempt.
