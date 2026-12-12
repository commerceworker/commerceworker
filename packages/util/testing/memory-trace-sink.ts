import { checkAbort } from '../src/check-abort.ts';
import { CommerceError } from '../src/commerce-error.ts';
import { integer, type SafeSpan, type TraceSink } from '../src/contracts.ts';
export class MemoryTraceSink implements TraceSink {
  #events: SafeSpan[] = [];
  #limit: number;
  #dropped = 0;
  #closed = false;
  constructor(limit = 256) {
    this.#limit = integer(limit);
  }
  record(span: SafeSpan): void {
    if (this.#closed) throw new CommerceError('closed');
    if (this.#events.length === this.#limit) {
      this.#dropped++;
      return;
    }
    this.#events.push({ outcome: span.outcome === 'ok' ? 'ok' : 'failed' });
  }
  get dropped(): number {
    return this.#dropped;
  }
  get events(): readonly SafeSpan[] {
    return structuredClone(this.#events);
  }
  async close(signal?: AbortSignal): Promise<void> {
    this.#closed = true;
    this.#events = [];
    if (signal) checkAbort(signal);
  }
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}
