import {
  boundedList,
  type Clock,
  type Context,
  checkAbort,
  context,
  identifier,
  integer,
  natural,
  requireValid,
  TimedOperation,
} from '@commerce-primitives/util';
import {
  type SignatureFields,
  signature,
  signedBytes,
  type VerifiedDelivery,
  verificationKey,
  type WebhookKeySource,
} from './envelope.ts';
import { VerificationError } from './verification-error.ts';
export interface VerificationLimits {
  readonly bodyBytes?: number;
  readonly candidates?: number;
  readonly skewSeconds?: number;
  readonly timeoutMs?: number;
  readonly concurrency?: number;
}
export class WebhookVerifier {
  #keys: WebhookKeySource;
  #clock: Clock;
  #body: number;
  #max: number;
  #skew: number;
  #calls: TimedOperation<(s: AbortSignal) => Promise<VerifiedDelivery>, VerifiedDelivery>;
  constructor(keys: WebhookKeySource, clock: Clock, limits: VerificationLimits = {}) {
    if (typeof keys?.keys !== 'function' || typeof clock?.now !== 'function')
      throw new TypeError('Invalid verifier dependency');
    this.#keys = keys;
    this.#clock = clock;
    this.#body = integer(limits.bodyBytes ?? 262144);
    this.#max = integer(limits.candidates ?? 2);
    this.#skew = integer(limits.skewSeconds ?? 300, 0);
    this.#calls = new TimedOperation(
      { run: (call, s) => call(s) },
      clock,
      limits.timeoutMs ?? 5000,
      limits.concurrency ?? 16,
    );
  }
  async verify(
    input: Context,
    endpoint: string,
    body: Uint8Array,
    header: SignatureFields,
    signal: AbortSignal,
  ): Promise<VerifiedDelivery> {
    checkAbort(signal);
    try {
      const ctx = Object.freeze(context(input));
      identifier(endpoint);
      const h = signature(header);
      requireValid(body instanceof Uint8Array && body.byteLength <= this.#body);
      const copy = new Uint8Array(body);
      return await this.#calls.run(async (s) => {
        const message = signedBytes(ctx.tenant, endpoint, h, copy, this.#body);
        const mac = Uint8Array.from(h.mac.match(/../g)!, (v) => Number.parseInt(v, 16));
        const now = () => Math.floor(natural(this.#clock.now()) / 1000);
        requireValid(Math.abs(now() - h.timestamp) <= this.#skew);
        const rows = boundedList(await this.#keys.keys(ctx, endpoint, h.keyId, s), this.#max);
        checkAbort(s);
        const candidates = rows.map((row) => {
          const k = verificationKey(row);
          requireValid(k.tenant === ctx.tenant && k.endpoint === endpoint && k.keyId === h.keyId);
          return k;
        });
        for (const k of candidates) {
          const current = now();
          if (
            h.timestamp < k.from ||
            h.timestamp >= k.until ||
            current < k.from ||
            current >= k.until
          )
            continue;
          if (await crypto.subtle.verify('HMAC', k.key, mac, message)) {
            const digest = Array.from(
              new Uint8Array(await crypto.subtle.digest('SHA-256', copy)),
              (v) => v.toString(16).padStart(2, '0'),
            ).join('');
            const at = now();
            checkAbort(s);
            requireValid(at >= k.from && at < k.until && Math.abs(at - h.timestamp) <= this.#skew);
            return Object.freeze({
              tenant: ctx.tenant,
              endpoint,
              deliveryId: h.deliveryId,
              timestamp: h.timestamp,
              get body(): Uint8Array {
                return copy.slice();
              },
              digest,
            });
          }
        }
        throw new VerificationError();
      }, signal);
    } catch {
      checkAbort(signal);
      throw new VerificationError();
    }
  }
  close(signal?: AbortSignal): Promise<void> {
    return this.#calls.close(signal);
  }
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}
