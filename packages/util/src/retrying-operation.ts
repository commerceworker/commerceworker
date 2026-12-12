import { checkAbort } from './check-abort.ts';
import { CommerceError } from './commerce-error.ts';
import { type Clock, integer, type Operation } from './contracts.ts';
export class RetryingOperation<I, O> implements Operation<I, O> {
  #inner: Operation<I, O>;
  #clock: Clock;
  #attempts: number;
  constructor(inner: Operation<I, O>, clock: Clock, attempts = 3) {
    if (typeof inner?.run !== 'function' || typeof clock?.sleep !== 'function')
      throw new TypeError('Invalid dependency');
    this.#inner = inner;
    this.#clock = clock;
    this.#attempts = integer(attempts);
  }
  async run(input: I, signal: AbortSignal): Promise<O> {
    for (let n = 1; ; n++) {
      checkAbort(signal);
      try {
        return await this.#inner.run(input, signal);
      } catch (e) {
        checkAbort(signal);
        if (!(e instanceof CommerceError)) throw new CommerceError('invalid', { cause: e });
        if (e.code !== 'transient' || n >= this.#attempts) throw e;
        await this.#clock.sleep(Math.min(1000, 100 * 2 ** (n - 1)), signal);
      }
    }
  }
}
