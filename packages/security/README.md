# @commerceworker/security

Use `WebhookVerifier.verify(ctx, endpoint, rawBody, signatureFields(header), signal)` for senders implementing the v1 envelope. Resolve tenant, endpoint and account from trusted application configuration. Bound the incoming stream before buffering it. Verify the exact transmitted bytes before parsing JSON.

```ts
import { signatureFields, signedBytes, WebhookVerifier } from '@commerceworker/security'
import { MemoryWebhookKeys } from '@commerceworker/security/testing'
import { id, type Context } from '@commerceworker/util'
import { ManualClock } from '@commerceworker/util/testing'

const secret = crypto.getRandomValues(new Uint8Array(32))
const hmac = (usage: KeyUsage) =>
  crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, [usage])
const keys = new MemoryWebhookKeys([{ tenant: 'shop', endpoint: 'payments', keyId: 'k1',
  from: 0, until: 1_000, key: await hmac('verify') }])
const clock = new ManualClock(100_000)
const verifier = new WebhookVerifier(keys, clock)
const ctx: Context = { tenant: id('shop'), correlation: id('request') }
const signal = new AbortController().signal

// The sender signs the framed fields with signedBytes and sends the header.
const body = new TextEncoder().encode('{"event":"captured"}')
const delivery = { version: 'v1', deliveryId: 'd1', keyId: 'k1', timestamp: 100 } as const
const mac = new Uint8Array(await crypto.subtle.sign('HMAC', await hmac('sign'),
  signedBytes('shop', 'payments', delivery, body)))
const hex = Array.from(mac, (b) => b.toString(16).padStart(2, '0')).join('')
const header = `v=v1,id=d1,kid=k1,ts=100,mac=${hex}`

const verified = await verifier.verify(ctx, 'payments', body, signatureFields(header), signal)
if (verified.deliveryId !== 'd1') throw Error('Expected delivery d1')
await verifier.close()
await keys.close()
await clock.close()
```

The clock reads milliseconds, so `ManualClock(100_000)` is Unix second 100, the same second as the header's `ts`.

The header contains five comma-separated fields, for example `v=v1,id=delivery,kid=rotation,ts=100,mac=<64 lowercase hex digits>`. Timestamp is canonical decimal Unix seconds. HMAC-SHA-256 covers seven fields in order: version, tenant, endpoint, delivery ID, key ID, timestamp and raw body. Prefix each field with its unsigned 32-bit big-endian byte length. Text fields use UTF-8. Use a key of at least 256 bits. Each key row's `from` and `until` are Unix epoch seconds, not milliseconds. Both signature time and verification time must fall inside the key's half-open validity interval `[from, until)`.

`verify` resolves only for an authentic delivery. A bad signature, malformed header or body, wrong scope, expired key or malformed key-source response rejects with `VerificationError` (code `verification`). An operational failure rejects with its own code: `capacity`, `timeout`, `transient`, `internal`, `closed` or `aborted`. A key source that throws anything other than a `CommerceError` produces `internal`. These errors still deny the delivery. Their message and `cause` carry only the code, never the source's error text.

Defaults are 256 KiB per body (at most 16 MiB), 2 candidate keys (at most 64), 300 seconds of clock skew (at most 86400), 16 concurrent verifications and a 5-second deadline. Unknown limit keys throw `TypeError`. Header parsing accepts at most 2 KiB. During rotation, provision overlapping scoped keys through `WebhookKeySource`. Each read of the verified delivery’s `body` returns a fresh copy of the authenticated bytes. Read it once per handler to avoid repeated allocations. The delivery’s `digest` is the SHA-256 digest of those bytes. Application storage owns durable delivery deduplication and processing. For a vendor with a different signing format, use its protocol at ingress.

The testing entry exports `MemoryWebhookKeys` and `testWebhookKeySource(create, signal)`. The suite calls `create(rows, { candidates })` and expects a lookup with more matching rows than `candidates` to refuse with `capacity`. The [delivery example](../../examples/financial/webhook.ts) records authenticated delivery IDs and reconciles the corresponding processor attempt.

`signatureFields(header, maxBytes?)` accepts ASCII signature fields up to 2,048 bytes by default.
