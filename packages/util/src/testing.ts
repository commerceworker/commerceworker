import { CommerceError } from './commerce-error.ts';

export * from '../testing/manual-clock.ts';
export * from '../testing/memory-trace-sink.ts';
export * from '../testing/scripted-operation.ts';

import type { Clock, Operation, TraceSink } from './contracts.ts';
export async function testClock(
  clock: Clock,
  advance: (ms: number) => void,
  signal: AbortSignal,
): Promise<void> {
  const cancel = new AbortController();
  const interrupted = clock.sleep(1000, cancel.signal);
  cancel.abort();
  let aborted = false;
  try {
    await interrupted;
  } catch (error) {
    aborted = error instanceof CommerceError && error.code === 'aborted';
  }
  if (!aborted) throw Error('Clock ignored cancellation');
  const start = clock.now();
  const wait = clock.sleep(1, signal);
  advance(1);
  await wait;
  if (clock.now() < start + 1) throw Error('Clock did not advance');
}
export async function testOperation(
  op: Operation<number, number>,
  signal: AbortSignal,
): Promise<void> {
  if ((await op.run(7, signal)) !== 7) throw Error('Expected echo operation');
  let refused = false;
  try {
    await op.run(7, AbortSignal.abort());
  } catch {
    refused = true;
  }
  if (!refused) throw Error('Expected abort');
}
export function testTraceSink(
  sink: TraceSink,
  read: () => readonly { readonly outcome: string }[],
): void {
  sink.record({ outcome: 'ok' });
  if (read()[0]?.outcome !== 'ok') throw Error('Missing span');
}
export { expectRefusal } from '../testing/contract-refusal.ts';
export * from '../testing/fixture-table.ts';
