import { checkAbort } from './check-abort.ts';
import { CommerceError } from './commerce-error.ts';

export * from '../testing/manual-clock.ts';
export * from '../testing/memory-trace-sink.ts';
export * from '../testing/scripted-operation.ts';

import type { Clock, Operation, TraceSink } from './contracts.ts';

function check(condition: unknown, name: string): asserts condition {
  if (!condition) throw new Error(`Contract case failed: ${name}`);
}
async function code(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return error instanceof CommerceError ? error.code : 'untyped';
  }
}
/**
 * Clock contract: pre-abort, abort during wait, exact expiry boundary, ordered wakeups and
 * deterministic advance. `advance` moves the fixture's time forward by `ms`. Pass
 * `{ exact: false }` for a clock driven by real timers.
 */
export async function testClock(
  clock: Clock,
  advance: (ms: number) => void | Promise<void>,
  signal: AbortSignal,
  options: Readonly<{ exact?: boolean }> = {},
): Promise<void> {
  // Real timers may fire a millisecond early or out of order; pass `exact: false` for them to
  // skip the boundary and ordering cases, which need a deterministic fixture clock.
  const strict = options.exact ?? true;
  check((await code(clock.sleep(1, AbortSignal.abort()))) === 'aborted', 'pre-aborted sleep');
  const cancel = new AbortController();
  const interrupted = clock.sleep(1000, cancel.signal);
  cancel.abort();
  check((await code(interrupted)) === 'aborted', 'abort during wait');
  const start = clock.now();
  const order: number[] = [];
  const late = clock.sleep(3, signal).then(() => order.push(3));
  const early = clock.sleep(2, signal).then(() => order.push(2));
  let fired = false;
  let firedAt = 0;
  const exact = clock.sleep(2, signal).then(() => {
    fired = true;
    firedAt = clock.now();
  });
  await advance(1);
  await Promise.resolve();
  if (strict) check(!fired || firedAt >= start + 2, 'no wakeup before the deadline');
  await advance(1);
  await Promise.all([early, exact]);
  check(fired && (!strict || clock.now() >= start + 2), 'wakeup at the exact deadline');
  await advance(1);
  await late;
  check(strict ? order.join() === '2,3' : order.length === 2, 'ordered wakeups');
}
/** Operation contract: one result per call, signal reaches the inner call, pre-abort refused. */
export async function testOperation(
  implementation:
    | Operation<number, number>
    | ((inner: Operation<number, number>) => Operation<number, number>),
  signal: AbortSignal,
): Promise<void> {
  checkAbort(signal);
  const entered = Promise.withResolvers<AbortSignal>();
  const release = Promise.withResolvers<void>();
  const op =
    typeof implementation === 'function'
      ? implementation({
          run: async (n, s) => {
            checkAbort(s);
            if (n === 9) {
              entered.resolve(s);
              await release.promise;
            }
            return n;
          },
        })
      : implementation;
  check((await op.run(7, signal)) === 7, 'echo');
  check((await op.run(8, signal)) === 8, 'one result per call');
  check((await code(op.run(7, AbortSignal.abort()))) === 'aborted', 'pre-aborted call');
  if (typeof implementation === 'function') {
    const controller = new AbortController();
    const pending = code(op.run(9, AbortSignal.any([signal, controller.signal])));
    try {
      const observed = await Promise.race([entered.promise, pending.then(() => undefined)]);
      controller.abort();
      check(observed?.aborted, 'abort reaches pending inner call');
    } finally {
      release.resolve();
    }
    check((await pending) === 'aborted', 'abort during call');
  }
}
/** TraceSink contract: allowlisted attributes, bounded buffer with drop count, detached reads. */
export function testTraceSink(
  sink: TraceSink,
  read: () => readonly { readonly outcome: string }[],
  options: Readonly<{ limit?: number; dropped?: () => number }> = {},
): void {
  sink.record({ outcome: 'ok', secret: 'canary' } as never);
  const first = read();
  check(first[0]?.outcome === 'ok', 'span recorded');
  check(!JSON.stringify(first).includes('canary'), 'attributes allowlisted');
  (first as { outcome: string }[]).pop?.();
  check(read().length >= 1, 'snapshot detached');
  if (options.limit !== undefined && options.dropped) {
    for (let i = 0; i <= options.limit; i++) sink.record({ outcome: 'failed' });
    check(read().length === options.limit, 'buffer bounded');
    check(options.dropped() >= 1, 'drops counted');
  }
}
export { expectRefusal } from '../testing/contract-refusal.ts';
export * from '../testing/fixture-table.ts';
