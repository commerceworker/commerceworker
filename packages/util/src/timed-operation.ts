import { CapacityError } from './capacity-error.ts';
import { checkAbort } from './check-abort.ts';
import { CommerceError, operationError } from './commerce-error.ts';
import { type Clock, integer, type Operation } from './contracts.ts';
export class TimedOperation<I, O> implements Operation<I, O> {
  #inner: Operation<I, O>;
  #clock: Clock;
  #ms: number;
  #active = 0;
  #lifetime = new AbortController();
  #limit: number;
  #mapError: (error: unknown) => CommerceError;
  constructor(
    inner: Operation<I, O>,
    clock: Clock,
    ms = 5000,
    maxActive = 16,
    mapError: (error: unknown) => CommerceError = operationError,
  ) {
    if (typeof inner?.run !== 'function' || typeof clock?.sleep !== 'function')
      throw new TypeError('Invalid dependency');
    if (typeof mapError !== 'function') throw new TypeError('Invalid error mapper');
    this.#mapError = mapError;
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
    // Acquire the deadline before the inner call starts. A clock that refuses the wait (full or
    // closed) then fails the call before any effect, so a refusal never hides a started write.
    let sleeping: Promise<void>;
    try {
      sleeping = this.#clock.sleep(this.#ms, combined);
    } catch (error) {
      controller.abort();
      throw operationError(error);
    }
    const deadline = sleeping.then(
      () => 'elapsed' as const,
      () => 'failed' as const,
    );
    try {
      // A clock refusal (capacity, closed) is already settled here, so it wins this race.
      await Promise.race([sleeping, Promise.resolve()]);
    } catch (error) {
      controller.abort();
      checkAbort(signal);
      if (this.#lifetime.signal.aborted) throw new CommerceError('closed');
      throw operationError(error);
    }
    if (this.#active >= this.#limit) {
      controller.abort();
      throw new CapacityError();
    }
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
      const winner = await Promise.race([
        work.then((value) => ({ value })),
        deadline.then(() => null),
      ]);
      checkAbort(signal);
      if (winner) return winner.value;
      // The deadline ended or failed while the call was in flight: its outcome is unknown.
      throw new CommerceError('timeout');
    } catch (error) {
      checkAbort(signal);
      let mapped: CommerceError;
      try {
        mapped = this.#mapError(error);
        if (!(mapped instanceof CommerceError)) mapped = operationError(error);
      } catch {
        mapped = operationError(error);
      }
      throw mapped;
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
