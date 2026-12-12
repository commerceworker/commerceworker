import { integer } from '../src/contracts.ts';
import { SleepClock } from '../src/sleep-clock.ts';
export class ManualClock extends SleepClock {
  #at: number;
  #waiting = new Map<() => void, number>();
  constructor(at = 0, maxWaits = 256) {
    super(maxWaits);
    this.#at = integer(at, 0);
  }
  now(): number {
    return this.#at;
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
