import { checkAbort } from './check-abort.ts';
import { operationError } from './commerce-error.ts';
import type { Operation, Outcome, TraceSink } from './contracts.ts';
import { type ErrorMapper, mappedError } from './mapped-error.ts';
export class TracedOperation<I, O> implements Operation<I, O> {
  #inner: Operation<I, O>;
  #sink: TraceSink;
  #mapError: ErrorMapper;
  /** `mapError` works as in RetryingOperation; the default keeps only the diagnostic code. */
  constructor(inner: Operation<I, O>, sink: TraceSink, mapError: ErrorMapper = operationError) {
    if (typeof inner?.run !== 'function' || typeof sink?.record !== 'function')
      throw new TypeError('Invalid dependency');
    if (typeof mapError !== 'function') throw new TypeError('Invalid error mapper');
    this.#mapError = mapError;
    this.#inner = inner;
    this.#sink = sink;
  }
  async run(input: I, signal: AbortSignal): Promise<O> {
    checkAbort(signal);
    let outcome: Outcome = 'failed';
    try {
      const result = await this.#inner.run(input, signal);
      checkAbort(signal);
      outcome = 'ok';
      return result;
    } catch (error) {
      checkAbort(signal);
      throw mappedError(this.#mapError, error);
    } finally {
      try {
        Promise.resolve(this.#sink.record({ outcome })).catch(() => {});
      } catch {
        /* Observers cannot change the operation result. */
      }
    }
  }
}
