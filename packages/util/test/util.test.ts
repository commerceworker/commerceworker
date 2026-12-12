import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CapacityError,
  CommerceError,
  context,
  fields,
  id,
  identifier,
  operationError,
  RetryingOperation,
  SystemClock,
  safeDiagnostic,
  TimedOperation,
  TracedOperation,
} from '@commerceworker/util';
import {
  ManualClock,
  MemoryTraceSink,
  ScriptedOperation,
  testClock,
  testOperation,
  testTraceSink,
} from '@commerceworker/util/testing';

const signal = new AbortController().signal;
const echo = {
  run: async (n: number, s: AbortSignal) => {
    if (s.aborted) throw new CommerceError('aborted');
    return n;
  },
};
test('diagnostics drop input and unsafe causes', () => {
  assert.throws(() => id('bad id'), TypeError);
  assert.deepEqual(safeDiagnostic(new Error('secret')), { code: 'internal', retry: 'reconcile' });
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
    'internal',
    'reconciliation',
  ] as const) {
    const e = new CommerceError(code, { cause: new Error('secret') });
    assert.equal(safeDiagnostic(e).code, code);
    assert.doesNotMatch(JSON.stringify(e.cause), /secret/);
    assert.deepEqual(e.cause, { code: 'internal', retry: 'reconcile' });
  }
  const wrapped = new CommerceError('timeout', { cause: new CommerceError('transient') });
  assert.deepEqual(wrapped.cause, { code: 'transient', retry: 'retry' });
  assert.equal(new CommerceError('capacity').retry, 'never');
  assert.equal(new CommerceError('reconciliation').retry, 'reconcile');
  assert.deepEqual(new CapacityError({ cause: new Error('x') }).cause, {
    code: 'internal',
    retry: 'reconcile',
  });
});
test('clocks guard capacity, abort, ordering and disposal', async () => {
  const fixture = new ManualClock();
  await testClock(fixture, (ms) => fixture.advance(ms), signal);
  const clock = new ManualClock(0, 2);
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
  const real = new SystemClock();
  await testClock(real, (ms) => new Promise((resolve) => setTimeout(resolve, ms + 5)), signal, {
    exact: false,
  });
  await real.close();
});
test('retry only handles classified transient errors and honors caller abort', async () => {
  const clock = new ManualClock();
  await using scripted = new ScriptedOperation<number, number>([async (v) => v, async (v) => v]);
  await testOperation(scripted, signal);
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
  await assert.rejects(bad.run(1, signal), { code: 'internal' });
});
test('a clock that refuses the deadline fails the call before the inner call starts', async () => {
  let started = 0;
  const inner = {
    run: async () => {
      started++;
      return 1;
    },
  };
  const full = new ManualClock(0, 1);
  const parked = full.sleep(1000, signal);
  await assert.rejects(new TimedOperation(inner, full).run(0, signal), { code: 'capacity' });
  const closed = new ManualClock();
  await closed.close();
  await assert.rejects(new TimedOperation(inner, closed).run(0, signal), { code: 'closed' });
  assert.equal(started, 0);
  full.advance(1000);
  await parked;
});
test('a deadline failure after the inner call starts is reported as unknown outcome', async () => {
  const clock = new ManualClock();
  const op = new TimedOperation({ run: async () => new Promise<number>(() => {}) }, clock);
  const pending = op.run(1, signal);
  await new Promise((resolve) => setTimeout(resolve, 0));
  await clock.close();
  await assert.rejects(pending, { code: 'timeout', retry: 'reconcile' });
});
test('retry policies are bounded and retry only retryable classes', async () => {
  const clock = new ManualClock();
  assert.throws(() => new RetryingOperation(echo, clock, { attempts: 11 }), RangeError);
  assert.throws(
    () => new RetryingOperation(echo, clock, { baseMs: 2000, maxMs: 1000 }),
    RangeError,
  );
  let calls = 0;
  const flaky = new RetryingOperation(
    {
      run: async () => {
        calls++;
        if (calls === 1) throw new CommerceError('transient');
        return 4;
      },
    },
    new SystemClock(),
    { attempts: 2, baseMs: 0, maxMs: 0 },
  );
  assert.equal(await flaky.run(0, signal), 4);
  calls = 0;
  const full = new RetryingOperation(
    {
      run: async () => {
        calls++;
        throw new CapacityError();
      },
    },
    new SystemClock(),
    { attempts: 3, baseMs: 0, maxMs: 0 },
  );
  await assert.rejects(full.run(0, signal), { code: 'capacity' });
  assert.equal(calls, 1);
  let seen: AbortSignal | undefined;
  const probe = new RetryingOperation(
    {
      run: async (_: number, s: AbortSignal) => {
        seen = s;
        return 1;
      },
    },
    clock,
  );
  await probe.run(0, signal);
  assert.equal(seen, signal);
});
test('boundary helpers reject untrusted input with CommerceError', () => {
  for (const bad of ['bad id', '', 'x'.repeat(129), 5, null])
    assert.throws(() => identifier(bad), { code: 'invalid' });
  assert.throws(() => context(null as never), { code: 'invalid' });
  assert.throws(() => context({ tenant: 'a b', correlation: 'c' } as never), { code: 'invalid' });
  const hidden = { a: 1 };
  Object.defineProperty(hidden, 'b', { value: 2, enumerable: false });
  assert.throws(() => fields(hidden, ['a']), { code: 'invalid' });
  assert.throws(() => fields({ a: 1, [Symbol('s')]: 2 }, ['a']), { code: 'invalid' });
  fields({ a: 1 }, ['a']);
});
test('trace sinks are bounded and observer errors are isolated', async () => {
  const sink = new MemoryTraceSink(1);
  testTraceSink(sink, () => sink.events, { limit: 1, dropped: () => sink.dropped });
  const dropped = sink.dropped;
  await testOperation(new TracedOperation(echo, sink), signal);
  assert.equal(sink.dropped, dropped + 2);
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
  await new Promise((resolve) => setTimeout(resolve, 0));
  await op[Symbol.asyncDispose]();
  await assert.rejects(pending, { code: 'timeout' });
  await assert.rejects(op.run(1, signal), { code: 'closed' });
});

test('decorators honor an abort before delivering success and strip unsafe error properties', async () => {
  const clock = new ManualClock();
  const sink = new MemoryTraceSink();
  for (const wrap of [
    (op: typeof echo) => new TimedOperation(op, clock),
    (op: typeof echo) => new RetryingOperation(op, clock),
    (op: typeof echo) => new TracedOperation(op, sink),
  ]) {
    const controller = new AbortController();
    const cancelled = wrap({
      run: async () => {
        controller.abort();
        return 1;
      },
    });
    await assert.rejects(cancelled.run(0, controller.signal), { code: 'aborted' });
    const failure = Object.assign(new CommerceError('invalid'), {
      message: 'private response body',
      token: 'private credential',
    });
    await assert.rejects(
      wrap({
        run: async () => {
          throw failure;
        },
      }).run(0, signal),
      (e) => {
        assert.ok(e instanceof CommerceError);
        assert.equal(e.message, 'invalid');
        assert.equal('token' in e, false);
        return true;
      },
    );
  }
  assert.deepEqual(sink.events, [{ outcome: 'failed' }, { outcome: 'failed' }]);
});

test('retry and trace decorators rebuild errors by default and honor a guarded mapper', async () => {
  class SpecificError extends CommerceError {
    constructor() {
      super('conflict');
    }
  }
  const failing = {
    run: async (): Promise<number> => {
      throw new SpecificError();
    },
  };
  const keep = (e: unknown) => (e instanceof CommerceError ? e : operationError(e));
  const sink = { record: () => {} };
  const clock = new SystemClock();
  for (const [plain, mapped] of [
    [new RetryingOperation(failing, clock), new RetryingOperation(failing, clock, {}, keep)],
    [new TracedOperation(failing, sink), new TracedOperation(failing, sink, keep)],
  ] as const) {
    await assert.rejects(
      plain.run(0, signal),
      (e) => e instanceof CommerceError && !(e instanceof SpecificError) && e.code === 'conflict',
    );
    await assert.rejects(mapped.run(0, signal), (e) => e instanceof SpecificError);
  }
  const broken = new RetryingOperation(failing, clock, {}, () => {
    throw new Error('mapper bug');
  });
  await assert.rejects(broken.run(0, signal), { code: 'conflict' });
  assert.throws(() => new TracedOperation(failing, sink, 'x' as never), TypeError);
});
