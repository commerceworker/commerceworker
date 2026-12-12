import { checkAbort } from './check-abort.ts';
import { CommerceError } from './commerce-error.ts';
import type { Operation, Outcome, TraceSink } from './contracts.ts';
export class TracedOperation<I, O> implements Operation<I, O> {
  #inner: Operation<I, O>;
  #sink: TraceSink;
  constructor(inner: Operation<I, O>, sink: TraceSink) {
    if (typeof inner?.run !== 'function' || typeof sink?.record !== 'function')
      throw new TypeError('Invalid dependency');
    this.#inner = inner;
    this.#sink = sink;
  }
  async run(input: I, signal: AbortSignal): Promise<O> {
    checkAbort(signal);
    let outcome: Outcome = 'failed';
    try {
      const result = await this.#inner.run(input, signal);
      outcome = 'ok';
      return result;
    } catch (error) {
      throw error instanceof CommerceError
        ? error
        : new CommerceError('internal', { cause: error });
    } finally {
      try {
        Promise.resolve(this.#sink.record({ outcome })).catch(() => {});
      } catch {
        /* Observers cannot change the operation result. */
      }
    }
  }
}
