import { type Clock, integer, natural } from '@commerceworker/util';
import type { Attempt } from './attempt.ts';

/** What recovery does after a lookup reports that the processor has no record of an attempt. */
export type AbsenceDecision = 'declined' | 'submit' | 'park' | 'wait';
export interface RecoveryTiming {
  /** Automatic submission window for a new attempt. At most `retentionMs`. */
  readonly windowMs: number;
  /** How long the provider guarantees to remember an attempt it received. */
  readonly retentionMs: number;
  /** Delay before a non-terminal attempt is due again. */
  readonly delayMs: number;
}

/**
 * Decides submission deadlines, when to poll again and what a definitive absence means. It holds no
 * I/O and never changes state; the payment service commits what it decides.
 */
export class PaymentRecoveryPolicy {
  readonly windowMs: number;
  readonly retentionMs: number;
  readonly delayMs: number;
  #clock: Clock;
  constructor(clock: Clock, timing: RecoveryTiming) {
    if (typeof clock?.now !== 'function') throw new TypeError('Invalid clock');
    this.#clock = clock;
    this.retentionMs = integer(timing.retentionMs);
    this.windowMs = integer(timing.windowMs, 1, this.retentionMs);
    this.delayMs = integer(timing.delayMs, 1, 86400000);
  }
  now(): number {
    return natural(this.#clock.now());
  }
  /** The latest time the service may submit, capped by an optional caller deadline. */
  submitBefore(now: number, deadline?: number): number {
    return Math.min(natural(now + this.windowMs), deadline ?? Number.MAX_SAFE_INTEGER);
  }
  /** Until when a definitive absence still proves the processor never received the attempt. */
  missingUntil(now: number): number {
    return natural(now + this.retentionMs);
  }
  /** The next poll time for an attempt whose outcome is still open. */
  nextDue(now: number): number {
    return natural(now + this.delayMs);
  }
  /**
   * After this time the processor may have forgotten the attempt, so a `missing` lookup can never
   * become conclusive. Attempts without a recorded cutoff use the latest time it could have been.
   */
  retainedUntil(a: Attempt): number {
    const latest = Math.min(
      Number.MAX_SAFE_INTEGER,
      (a.preparedAt ?? a.submitBefore) + this.retentionMs,
    );
    return Math.min(a.missingUntil ?? latest, latest);
  }
  /**
   * Interprets a `missing` lookup that started at `startedAt` and returned at `finishedAt`.
   * - `declined`: a pending prepared attempt whose lookup started at or after the submission
   *   deadline and returned before the absence cutoff. The processor can no longer accept it.
   * - `submit`: a pending attempt that is not stopped, still inside its submission window.
   * - `park`: the lookup started after retention, so absence is permanently inconclusive.
   * - `wait`: poll again later.
   */
  absence(a: Attempt, startedAt: number, finishedAt: number): AbsenceDecision {
    const pending = a.result.status === 'pending';
    if (
      pending &&
      a.preparedAt !== undefined &&
      a.missingUntil !== undefined &&
      startedAt >= a.submitBefore &&
      finishedAt < this.retainedUntil(a)
    )
      return 'declined';
    if (
      pending &&
      a.preparedAt !== undefined &&
      !a.stopped &&
      finishedAt < Math.min(a.submitBefore, this.retainedUntil(a))
    )
      return 'submit';
    if (startedAt >= this.retainedUntil(a)) return 'park';
    return 'wait';
  }
}
