import {
  type CommerceStore,
  type EntityKey,
  type Mutation,
  TimedStore,
} from '@commerceworker/events';
import { type Clock, type Context, identifier } from '@commerceworker/util';

export type StoreTiming = Readonly<{
  timeoutMs?: number;
  storeTimeoutMs?: number;
  concurrency?: number;
}>;

export const recordKey = (kind: string, value: string): EntityKey => ({
  kind,
  id: identifier(value),
});

export function guard(ctx: Context, kind: string, value: string, expected: number): Mutation {
  return {
    tenant: ctx.tenant,
    guards: [{ key: recordKey(kind, value), expected }],
    writes: [],
    facts: [],
    due: [],
  };
}

/** Uses a store that is already a `TimedStore` as is; wraps any other store, which is then owned. */
export function timedStore(
  store: CommerceStore,
  clock: Clock,
  timing: StoreTiming,
): { readonly store: TimedStore; readonly owned: boolean } {
  if (store instanceof TimedStore) return { store, owned: false };
  return {
    store: new TimedStore(
      store,
      clock,
      timing.storeTimeoutMs,
      timing.concurrency,
      timing.timeoutMs,
    ),
    owned: true,
  };
}

/** Throws `TypeError` for an option key the constructor does not know. */
export function knownOptions(options: object, allowed: readonly string[]): void {
  if (options === null || typeof options !== 'object') throw new TypeError('Invalid order options');
  for (const key of Reflect.ownKeys(options))
    if (typeof key !== 'string' || !allowed.includes(key))
      throw new TypeError('Unknown order option');
}
