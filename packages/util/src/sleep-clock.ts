import { AbortedError } from './aborted-error.ts';
import { CapacityError } from './capacity-error.ts';
import { checkAbort } from './check-abort.ts';
import { CommerceError } from './commerce-error.ts';
import { type Clock, integer } from './contracts.ts';

export abstract class SleepClock implements Clock {
  #pending = new Set<() => void>();
  #closed = false;
  readonly maxWaits: number;
  constructor(maxWaits = 256) {
    this.maxWaits = integer(maxWaits);
  }
  abstract now(): number;
  protected abstract schedule(ms: number, done: () => void): () => void;
  async sleep(ms: number, signal: AbortSignal): Promise<void> {
    integer(ms, 0, 2147483647);
    checkAbort(signal);
    if (this.#closed) throw new CommerceError('closed');
    if (this.#pending.size >= this.maxWaits) throw new CapacityError();
    await new Promise<void>((resolve, reject) => {
      const finish = (err?: CommerceError) => {
        cancel();
        this.#pending.delete(close);
        signal.removeEventListener('abort', abort);
        if (err) reject(err);
        else resolve();
      };
      const close = () => finish(new CommerceError('closed'));
      const abort = () => finish(new AbortedError());
      const cancel = this.schedule(ms, () => finish());
      this.#pending.add(close);
      signal.addEventListener('abort', abort, { once: true });
    });
  }
  async close(signal?: AbortSignal): Promise<void> {
    this.#closed = true;
    for (const cancel of this.#pending) cancel();
    if (signal) checkAbort(signal);
  }
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}
