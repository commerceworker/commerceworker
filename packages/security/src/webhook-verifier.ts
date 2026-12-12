import {
  boundedList,
  CapacityError,
  type Clock,
  CommerceError,
  type Context,
  checkAbort,
  context,
  identifier,
  integer,
  requireValid,
  TimedOperation,
} from '@commerceworker/util';
import {
  type SignatureFields,
  signature,
  signedBytes,
  type VerificationKey,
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
const limitKeys: readonly string[] = [
  'bodyBytes',
  'candidates',
  'skewSeconds',
  'timeoutMs',
  'concurrency',
];
/**
 * Codes that describe an operational failure rather than a bad delivery. They pass through with
 * their own code so the caller can retry or reconcile. Every one of them still denies the delivery.
 */
const operational: ReadonlySet<string> = new Set([
  'capacity',
  'timeout',
  'transient',
  'internal',
  'closed',
  'aborted',
]);
function deny(error: unknown): CommerceError {
  if (error instanceof CommerceError && operational.has(error.code)) return error;
  return new VerificationError();
}
export class WebhookVerifier {
  #keys: WebhookKeySource;
  #clock: Clock;
  #body: number;
  #buffered = 0;
  #concurrency: number;
  #max: number;
  #skew: number;
  #calls: TimedOperation<(s: AbortSignal) => Promise<VerifiedDelivery>, VerifiedDelivery>;
  constructor(keys: WebhookKeySource, clock: Clock, limits: VerificationLimits = {}) {
    if (typeof keys?.keys !== 'function' || typeof clock?.now !== 'function')
      throw new TypeError('Invalid verifier dependency');
    if (limits === null || typeof limits !== 'object')
      throw new TypeError('Invalid verifier limits');
    for (const key of Object.keys(limits))
      if (!limitKeys.includes(key)) throw new TypeError('Unknown verifier limit');
    this.#keys = keys;
    this.#clock = clock;
    this.#body = integer(limits.bodyBytes ?? 262144, 1, 16 * 1024 * 1024);
    this.#max = integer(limits.candidates ?? 2, 1, 64);
    this.#skew = integer(limits.skewSeconds ?? 300, 0, 86400);
    this.#concurrency = integer(limits.concurrency ?? 16);
    this.#calls = new TimedOperation(
      { run: (call, s) => call(s) },
      clock,
      limits.timeoutMs ?? 5000,
      this.#concurrency,
    );
  }
  /**
   * Resolves only for an authentic delivery. A bad signature, format or scope rejects with
   * `VerificationError`. An operational failure (capacity, timeout, transient, internal, closed or
   * aborted) rejects with its own code. Neither ever accepts the delivery.
   */
  async verify(
    input: Context,
    endpoint: string,
    body: Uint8Array,
    header: SignatureFields,
    signal: AbortSignal,
  ): Promise<VerifiedDelivery> {
    checkAbort(signal);
    if (this.#buffered >= this.#concurrency) throw new CapacityError();
    this.#buffered++;
    try {
      let ctx: Context;
      let h: SignatureFields;
      let copy: Uint8Array<ArrayBuffer>;
      try {
        ctx = Object.freeze(context(input));
        identifier(endpoint);
        h = signature(header);
        requireValid(body instanceof Uint8Array && body.byteLength <= this.#body);
        copy = new Uint8Array(body);
      } catch {
        throw new VerificationError();
      }
      try {
        return await this.#calls.run((s) => this.#verify(ctx, endpoint, copy, h, s), signal);
      } catch (error) {
        checkAbort(signal);
        throw deny(error);
      }
    } finally {
      this.#buffered--;
    }
  }
  #now(): number {
    let at: unknown;
    try {
      at = this.#clock.now();
    } catch (error) {
      throw error instanceof CommerceError
        ? error
        : new CommerceError('internal', { cause: error });
    }
    if (typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0)
      throw new CommerceError('internal');
    return Math.floor(at / 1000);
  }
  async #lookup(
    ctx: Context,
    endpoint: string,
    keyId: string,
    s: AbortSignal,
  ): Promise<readonly VerificationKey[]> {
    let rows: unknown;
    try {
      rows = await this.#keys.keys(ctx, endpoint, keyId, s);
    } catch (error) {
      checkAbort(s);
      // A key-source outage is operational. It denies the delivery without leaking its message.
      throw error instanceof CommerceError
        ? error
        : new CommerceError('internal', { cause: error });
    }
    checkAbort(s);
    try {
      // An oversized or malformed response is a contract violation: deny it as unverifiable.
      return boundedList(rows as readonly VerificationKey[], this.#max).map((row) => {
        const k = verificationKey(row);
        requireValid(k.tenant === ctx.tenant && k.endpoint === endpoint && k.keyId === keyId);
        return k;
      });
    } catch {
      throw new VerificationError();
    }
  }
  async #verify(
    ctx: Context,
    endpoint: string,
    copy: Uint8Array<ArrayBuffer>,
    h: SignatureFields,
    s: AbortSignal,
  ): Promise<VerifiedDelivery> {
    const message = signedBytes(ctx.tenant, endpoint, h, copy, this.#body);
    const mac = Uint8Array.from(h.mac.match(/../g)!, (v) => Number.parseInt(v, 16));
    if (Math.abs(this.#now() - h.timestamp) > this.#skew) throw new VerificationError();
    const candidates = await this.#lookup(ctx, endpoint, h.keyId, s);
    for (const k of candidates) {
      const current = this.#now();
      if (h.timestamp < k.from || h.timestamp >= k.until || current < k.from || current >= k.until)
        continue;
      if (await crypto.subtle.verify('HMAC', k.key, mac, message)) {
        const digest = Array.from(
          new Uint8Array(await crypto.subtle.digest('SHA-256', copy)),
          (v) => v.toString(16).padStart(2, '0'),
        ).join('');
        const at = this.#now();
        checkAbort(s);
        if (at < k.from || at >= k.until || Math.abs(at - h.timestamp) > this.#skew)
          throw new VerificationError();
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
  }
  close(signal?: AbortSignal): Promise<void> {
    return this.#calls.close(signal);
  }
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}
