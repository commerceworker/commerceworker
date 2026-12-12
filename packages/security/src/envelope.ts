import { type Context, fields, identifier, natural, requireValid } from '@commerceworker/util';
export type DeliveryFields = Readonly<{
  version: 'v1';
  deliveryId: string;
  keyId: string;
  timestamp: number;
}>;
export type SignatureFields = DeliveryFields & Readonly<{ mac: string }>;
export type VerificationKey = Readonly<{
  tenant: string;
  endpoint: string;
  keyId: string;
  from: number;
  until: number;
  key: CryptoKey;
}>;
export interface WebhookKeySource {
  keys(
    ctx: Context,
    endpoint: string,
    keyId: string,
    signal: AbortSignal,
  ): Promise<readonly VerificationKey[]>;
}
export type VerifiedDelivery = Readonly<{
  tenant: string;
  endpoint: string;
  deliveryId: string;
  timestamp: number;
  body: Uint8Array;
  digest: string;
}>;
export function signatureFields(header: string, maxBytes = 2048): SignatureFields {
  requireValid(typeof header === 'string' && header.length <= natural(maxBytes, 1));
  const values = new Map<string, string>();
  for (const part of header.split(',')) {
    const match = /^(v|id|kid|ts|mac)=([A-Za-z0-9_-]+)$/.exec(part);
    requireValid(match && !values.has(match[1]!));
    values.set(match[1]!, match[2]!);
  }
  const ts = values.get('ts');
  requireValid(
    values.size === 5 && values.get('v') === 'v1' && ts && /^(0|[1-9][0-9]{0,15})$/.test(ts),
  );
  return signature({
    version: 'v1',
    deliveryId: identifier(values.get('id')),
    keyId: identifier(values.get('kid')),
    timestamp: natural(Number(ts)),
    mac: values.get('mac')!,
  });
}
export function signature(s: SignatureFields): SignatureFields {
  fields(s, ['version', 'deliveryId', 'keyId', 'timestamp', 'mac']);
  requireValid(s.version === 'v1' && typeof s.mac === 'string' && /^[0-9a-f]{64}$/.test(s.mac));
  return {
    version: 'v1',
    deliveryId: identifier(s.deliveryId),
    keyId: identifier(s.keyId),
    timestamp: natural(s.timestamp),
    mac: s.mac,
  };
}
export function signedBytes(
  tenant: string,
  endpoint: string,
  delivery: DeliveryFields,
  body: Uint8Array,
  maxBytes = 262144,
): Uint8Array<ArrayBuffer> {
  requireValid(delivery !== null && typeof delivery === 'object');
  requireValid(
    delivery.version === 'v1' &&
      body instanceof Uint8Array &&
      body.byteLength <= natural(maxBytes, 1),
  );
  const encoder = new TextEncoder();
  const parts = [
    delivery.version,
    identifier(tenant),
    identifier(endpoint),
    identifier(delivery.deliveryId),
    identifier(delivery.keyId),
    String(natural(delivery.timestamp)),
  ].map((v) => encoder.encode(v));
  const all = [...parts, body];
  const out = new Uint8Array(all.reduce((n, p) => n + 4 + p.byteLength, 0));
  const view = new DataView(out.buffer);
  let offset = 0;
  for (const part of all) {
    view.setUint32(offset, part.length);
    out.set(part, offset + 4);
    offset += 4 + part.length;
  }
  return out;
}
/**
 * Validates a key row from a key source. `from` and `until` are Unix epoch seconds and form the
 * half-open interval `[from, until)`. Malformed rows throw `CommerceError('invalid')`.
 */
export function verificationKey(record: VerificationKey): VerificationKey {
  fields(record, ['tenant', 'endpoint', 'keyId', 'from', 'until', 'key']);
  const { tenant, endpoint, keyId, from, until, key } = record;
  requireValid(typeof CryptoKey === 'function' && (key as unknown) instanceof CryptoKey);
  const alg = key.algorithm as Partial<HmacKeyAlgorithm>;
  requireValid(
    key.type === 'secret' &&
      alg.name === 'HMAC' &&
      alg.hash?.name === 'SHA-256' &&
      typeof alg.length === 'number' &&
      alg.length >= 256 &&
      key.usages.includes('verify'),
  );
  const start = natural(from);
  return {
    tenant: identifier(tenant),
    endpoint: identifier(endpoint),
    keyId: identifier(keyId),
    key,
    from: start,
    until: natural(until, start + 1),
  };
}
