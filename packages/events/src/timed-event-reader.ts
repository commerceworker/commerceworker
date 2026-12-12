import { type Clock, type Context, checkAbort, TimedOperation } from '@commerceworker/util';
import type { EventPage, EventReader } from './index.ts';
import { storeError } from './store-error.ts';

/** Bounds event-reader waits and sanitizes errors. Unknown adapter failures become `internal`. */
export class TimedEventReader implements EventReader {
  #inner: EventReader;
  #calls: TimedOperation<(s: AbortSignal) => Promise<EventPage>, EventPage>;
  constructor(reader: EventReader, clock: Clock, timeoutMs = 5000, maxConcurrent = 16) {
    if (typeof reader?.read !== 'function') throw new TypeError('Invalid reader');
    this.#inner = reader;
    this.#calls = new TimedOperation(
      { run: (call, s) => call(s) },
      clock,
      timeoutMs,
      maxConcurrent,
    );
  }
  async read(
    ctx: Context,
    after: string | null,
    limit: number,
    signal: AbortSignal,
  ): Promise<EventPage> {
    try {
      return await this.#calls.run((s) => this.#inner.read(ctx, after, limit, s), signal);
    } catch (error) {
      checkAbort(signal);
      throw storeError(error, false);
    }
  }
  async close(signal?: AbortSignal): Promise<void> {
    await this.#calls.close(signal);
  }
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}
