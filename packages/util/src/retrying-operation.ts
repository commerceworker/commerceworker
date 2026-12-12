import { checkAbort } from './check-abort.ts';
import { operationError } from './commerce-error.ts';
import { type Clock, integer, type Operation } from './contracts.ts';
import { type ErrorMapper, mappedError } from './mapped-error.ts';

/** Bounds for RetryingOperation. Only `transient` failures are retried. */
export interface RetryPolicy {
  /** Total attempts including the first, 1 to 10. Default 3. */
  readonly attempts?: number;
  /** First backoff in milliseconds, doubled per retry. Default 100. */
  readonly baseMs?: number;
  /** Backoff ceiling in milliseconds. Default 1000. */
  readonly maxMs?: number;
}
export class RetryingOperation<I, O> implements Operation<I, O> {
  #inner: Operation<I, O>;
  #clock: Clock;
  #attempts: number;
  #baseMs: number;
  #maxMs: number;
  #mapError: ErrorMapper;
  /**
   * `mapError` rebuilds failures from the inner operation; the default keeps only the diagnostic
   * code. Pass one for a trusted domain operation whose error subclasses callers rely on.
   */
  constructor(
    inner: Operation<I, O>,
    clock: Clock,
    policy: RetryPolicy | number = {},
    mapError: ErrorMapper = operationError,
  ) {
    if (typeof inner?.run !== 'function' || typeof clock?.sleep !== 'function')
      throw new TypeError('Invalid dependency');
    if (typeof mapError !== 'function') throw new TypeError('Invalid error mapper');
    this.#mapError = mapError;
    const p = typeof policy === 'number' ? { attempts: policy } : policy;
    if (p === null || typeof p !== 'object') throw new TypeError('Invalid retry policy');
    this.#inner = inner;
    this.#clock = clock;
    this.#attempts = integer(p.attempts ?? 3, 1, 10);
    this.#maxMs = integer(p.maxMs ?? 1000, 0, 60_000);
    this.#baseMs = integer(p.baseMs ?? 100, 0, this.#maxMs);
  }
  async run(input: I, signal: AbortSignal): Promise<O> {
    for (let n = 1; ; n++) {
      checkAbort(signal);
      try {
        const value = await this.#inner.run(input, signal);
        checkAbort(signal);
        return value;
      } catch (e) {
        checkAbort(signal);
        const safe = mappedError(this.#mapError, e);
        if (safe.retry !== 'retry' || n >= this.#attempts) throw safe;
        try {
          await this.#clock.sleep(Math.min(this.#maxMs, this.#baseMs * 2 ** (n - 1)), signal);
        } catch (error) {
          checkAbort(signal);
          throw operationError(error);
        }
      }
    }
  }
}
