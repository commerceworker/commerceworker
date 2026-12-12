import {
  type Clock,
  CommerceError,
  type Context,
  checkAbort,
  safeDiagnostic,
  TimedOperation,
} from '@commerce-primitives/util';
import { IdempotencyConflictError } from './idempotency-conflict-error.ts';
import type {
  ChangeSet,
  CommerceStore,
  CommitReceipt,
  DueQuery,
  EntityKey,
  OperationKey,
  Page,
  Snapshot,
} from './index.ts';
import { VersionConflictError } from './version-conflict-error.ts';

/** Bounds adapter waits, including calls whose underlying adapter ignores cancellation. */
export class TimedStore implements CommerceStore {
  #inner: CommerceStore;
  #calls: TimedOperation<(s: AbortSignal) => Promise<unknown>, unknown>;
  #operations: TimedOperation<(s: AbortSignal) => Promise<unknown>, unknown>;
  #activeSignals = new WeakSet<AbortSignal>();
  constructor(
    store: CommerceStore,
    clock: Clock,
    timeoutMs = 5000,
    maxConcurrent = 16,
    operationTimeoutMs = 15000,
  ) {
    if (
      typeof store?.load !== 'function' ||
      typeof store.receipt !== 'function' ||
      typeof store.commit !== 'function' ||
      typeof store.due !== 'function'
    )
      throw new TypeError('Invalid store');
    this.#inner = store;
    this.#calls = new TimedOperation(
      { run: (call, s) => call(s) },
      clock,
      timeoutMs,
      maxConcurrent,
    );
    this.#operations = new TimedOperation(
      {
        run: async (call, s) => {
          this.#activeSignals.add(s);
          try {
            return await call(s);
          } finally {
            this.#activeSignals.delete(s);
          }
        },
      },
      clock,
      operationTimeoutMs,
      maxConcurrent,
    );
  }
  async withinDeadline<T>(work: (s: AbortSignal) => Promise<T>, signal: AbortSignal): Promise<T> {
    checkAbort(signal);
    if (this.#activeSignals.has(signal)) return work(signal);
    return (await this.#operations.run(work, signal)) as T;
  }
  async #call<T>(call: (s: AbortSignal) => Promise<T>, signal: AbortSignal): Promise<T> {
    try {
      return (await this.#calls.run(call, signal)) as T;
    } catch (error) {
      checkAbort(signal);
      const { code } = safeDiagnostic(error);
      if (code === 'conflict') throw new VersionConflictError();
      if (code === 'idempotency') throw new IdempotencyConflictError();
      throw new CommerceError(code, { cause: error });
    }
  }
  load(ctx: Context, key: EntityKey, s: AbortSignal): Promise<Snapshot | null> {
    return this.#call((signal) => this.#inner.load(ctx, key, signal), s);
  }
  receipt(ctx: Context, op: OperationKey, s: AbortSignal): Promise<CommitReceipt | null> {
    return this.#call((signal) => this.#inner.receipt(ctx, op, signal), s);
  }
  due(ctx: Context, q: DueQuery, s: AbortSignal): Promise<Page<EntityKey>> {
    return this.#call((signal) => this.#inner.due(ctx, q, signal), s);
  }
  commit(ctx: Context, change: ChangeSet, s: AbortSignal): Promise<CommitReceipt> {
    return this.#call((signal) => this.#inner.commit(ctx, change, signal), s);
  }
  async close(signal?: AbortSignal): Promise<void> {
    await Promise.all([this.#operations.close(signal), this.#calls.close(signal)]);
  }
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}
