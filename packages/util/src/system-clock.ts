import { SleepClock } from './sleep-clock.ts';
export class SystemClock extends SleepClock {
  now(): number {
    return Date.now();
  }
  protected schedule(ms: number, done: () => void): () => void {
    const timer = setTimeout(done, ms);
    return () => clearTimeout(timer);
  }
}
