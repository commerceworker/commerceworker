import { CapacityError } from './capacity-error.ts';
import { checkAbort } from './check-abort.ts';
import { CommerceError } from './commerce-error.ts';
import { type Clock, integer, type Operation } from './contracts.ts';
export class TimedOperation<I, O> implements Operation<I, O> {
  #inner: Operation<I, O>;
  #clock: Clock;
  #ms: number;
  #active = 0;
  #lifetime = new AbortController();
  #limit: number;
  constructor(inner: Operation<I, O>, clock: Clock, ms = 5000, maxActive = 16) {
    if (typeof inner?.run !== 'function' || typeof clock?.sleep !== 'function')
      throw new TypeError('Invalid dependency');
    this.#inner = inner;
    this.#clock = clock;
    this.#ms = integer(ms, 1, 2147483647);
    this.#limit = integer(maxActive);
  }
  async run(input: I, signal: AbortSignal): Promise<O> {
    checkAbort(signal);
    if (this.#lifetime.signal.aborted) throw new CommerceError('closed');
    if (this.#active >= this.#limit) throw new CapacityError();
    const controller = new AbortController();
    const combined = AbortSignal.any([controller.signal, signal, this.#lifetime.signal]);
    this.#active++;
    const work = Promise.resolve()
      .then(() => {
        checkAbort(combined);
        return this.#inner.run(input, combined);
      })
      .finally(() => {
        this.#active--;
      });
    try {
      return await Promise.race([
        work,
        this.#clock.sleep(this.#ms, combined).then(() => {
          throw new CommerceError('timeout');
        }),
      ]);
    } catch (error) {
      checkAbort(signal);
      throw error instanceof CommerceError ? error : new CommerceError('invalid', { cause: error });
    } finally {
      controller.abort();
    }
  }
  async close(signal?: AbortSignal): Promise<void> {
    this.#lifetime.abort();
    if (signal) checkAbort(signal);
  }
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}
