import { integer } from '../src/contracts.ts';
import { SleepClock } from '../src/sleep-clock.ts';
export class ManualClock extends SleepClock {
  #at: number;
  #advanceAfterRead = 0;
  #waiting = new Map<() => void, number>();
  constructor(at = 0, maxWaits = 256) {
    super(maxWaits);
    this.#at = integer(at, 0);
  }
  now(): number {
    const now = this.#at;
    if (this.#advanceAfterRead) {
      const ms = this.#advanceAfterRead;
      this.#advanceAfterRead = 0;
      this.advance(ms);
    }
    return now;
  }
  /** Returns the current instant once, then advances time for subsequent reads. */
  advanceAfterNextRead(ms: number): void {
    this.#advanceAfterRead = integer(ms);
  }
  protected schedule(ms: number, done: () => void): () => void {
    this.#waiting.set(done, integer(this.#at + ms, 0));
    return () => {
      this.#waiting.delete(done);
    };
  }
  advance(ms: number): void {
    this.#at = integer(this.#at + integer(ms, 0), 0);
    for (const [done, at] of [...this.#waiting].sort((a, b) => a[1] - b[1]))
      if (at <= this.#at) done();
  }
}
