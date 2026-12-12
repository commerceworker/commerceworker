import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CommerceError,
  id,
  RetryingOperation,
  SystemClock,
  safeDiagnostic,
  TimedOperation,
  TracedOperation,
} from '@commerce-primitives/util';
import {
  ManualClock,
  MemoryTraceSink,
  ScriptedOperation,
  testClock,
  testOperation,
  testTraceSink,
} from '@commerce-primitives/util/testing';

const signal = new AbortController().signal;
const echo = {
  run: async (n: number, s: AbortSignal) => {
    if (s.aborted) throw new CommerceError('aborted');
    return n;
  },
};
test('diagnostics drop input and unsafe causes', () => {
  assert.throws(() => id('bad id'));
  assert.deepEqual(safeDiagnostic(new Error('secret')), { code: 'invalid' });
  for (const code of [
    'aborted',
    'expired',
    'conflict',
    'timeout',
    'transient',
    'closed',
    'currency',
    'capacity',
    'idempotency',
    'invalid',
  ] as const) {
    const e = new CommerceError(code, { cause: new Error('secret') });
    assert.equal(safeDiagnostic(e).code, code);
    assert.doesNotMatch(String(e.cause), /secret/);
  }
});
test('clocks guard capacity, abort, ordering and disposal', async () => {
  const clock = new ManualClock(0, 2);
  await testClock(clock, (ms) => clock.advance(ms), signal);
  const ctrl = new AbortController();
  const first = clock.sleep(2, ctrl.signal);
  const second = clock.sleep(5, signal);
  await assert.rejects(clock.sleep(3, signal), { code: 'capacity' });
  clock.advance(1);
  ctrl.abort();
  await assert.rejects(first, { code: 'aborted' });
  await clock[Symbol.asyncDispose]();
  await assert.rejects(second, { code: 'closed' });
  await assert.rejects(clock.sleep(1, signal), { code: 'closed' });
  const system = new SystemClock();
  assert.ok(system.now() > 0);
  await system.sleep(1, signal);
  await system.close(signal);
});
test('retry only handles classified transient errors and honors caller abort', async () => {
  const clock = new ManualClock();
  const op = new ScriptedOperation<number, number>([
    async () => {
      throw new CommerceError('transient');
    },
    async (v) => v,
  ]);
  const retry = new RetryingOperation(op, clock);
  const result = retry.run(5, signal);
  await new Promise((resolve) => setTimeout(resolve, 0));
  clock.advance(100);
  assert.equal(await result, 5);
  await assert.rejects(op.run(1, signal), { code: 'capacity' });
  await op[Symbol.asyncDispose]();
  await testOperation(new RetryingOperation(echo, clock), signal);
  for (const error of [
    new CommerceError('conflict'),
    new Error('secret'),
    new CommerceError('transient'),
  ]) {
    const r = new RetryingOperation(
      {
        run: async () => {
          throw error;
        },
      },
      clock,
      1,
    );
    await assert.rejects(r.run(1, signal), CommerceError);
  }
  assert.throws(() => new ScriptedOperation([async () => 0], 0));
});
test('deadlines bound uncooperative calls and release capacity on settlement', async () => {
  const clock = new ManualClock();
  await testOperation(new TimedOperation(echo, clock), signal);
  const waiting = Promise.withResolvers<number>();
  const op = new TimedOperation({ run: async () => waiting.promise }, clock, 5, 1);
  const result = op.run(0, signal);
  await Promise.resolve();
  clock.advance(5);
  await assert.rejects(result, { code: 'timeout' });
  await assert.rejects(op.run(0, signal), { code: 'capacity' });
  waiting.resolve(3);
  const controller = new AbortController();
  const blocked = new TimedOperation({ run: async () => new Promise(() => {}) }, clock);
  const run = blocked.run(1, controller.signal);
  controller.abort();
  await assert.rejects(run, { code: 'aborted' });
  const bad = new TimedOperation(
    {
      run: async () => {
        throw Error('secret');
      },
    },
    clock,
  );
  await assert.rejects(bad.run(1, signal), { code: 'invalid' });
});
test('trace sinks are bounded and observer errors are isolated', async () => {
  const sink = new MemoryTraceSink(1);
  testTraceSink(sink, () => sink.events);
  await testOperation(new TracedOperation(echo, sink), signal);
  assert.equal(sink.dropped, 1);
  for (const record of [
    () => {
      throw Error('sync');
    },
    async () => {
      throw Error('async');
    },
  ]) {
    assert.equal(await new TracedOperation(echo, { record }).run(9, signal), 9);
  }
  for (const err of [new CommerceError('capacity'), new Error('secret')])
    await assert.rejects(
      new TracedOperation(
        {
          run: async () => {
            throw err;
          },
        },
        sink,
      ).run(0, signal),
      CommerceError,
    );
  await sink[Symbol.asyncDispose]();
  assert.throws(() => sink.record({ outcome: 'ok' }), { code: 'closed' });
});
test('disposing a timed operation cancels its active timer', async () => {
  const clock = new ManualClock();
  const op = new TimedOperation({ run: async () => new Promise(() => {}) }, clock);
  const pending = op.run(1, signal);
  await op[Symbol.asyncDispose]();
  await assert.rejects(pending, { code: 'aborted' });
  await assert.rejects(op.run(1, signal), { code: 'closed' });
});
