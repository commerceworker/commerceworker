export * from '../testing/memory-commerce-store.ts';
export * from '../testing/memory-event-reader.ts';

import { CommerceError, type Context, type ErrorCode, id } from '@commerceworker/util';
import { expectRefusal } from '@commerceworker/util/testing';
import {
  type ChangeSet,
  type CommerceStore,
  commandDigest,
  type EntityKey,
  type EventReader,
  type JsonObject,
} from './index.ts';

/** Limits the suite configures on each fresh backend. Every adapter must honor all of them. */
export interface StoreSuiteLimits {
  /** Largest `limit` accepted by `due` and `read`. Larger values must refuse with `invalid`. */
  readonly page: number;
  /** Receipt replay window: a receipt is visible while `now < committedAt + replayMs`. */
  readonly replayMs: number;
  /** Largest encoded snapshot. A larger write must refuse the whole commit with `capacity`. */
  readonly snapshotBytes: number;
  /** Deepest nesting of one stored value, payload or result, counting the value itself as 0. */
  readonly depth: number;
}
/**
 * One fresh, isolated backend per suite case. `first` and `second` are independently opened
 * clients sharing that backend, and `reader` reads its events. Time is a fixture control.
 */
export interface StoreFixture {
  readonly first: CommerceStore;
  readonly second: CommerceStore;
  readonly reader: EventReader;
  /** Store-authoritative time in epoch milliseconds, as the store itself reads it. */
  now(): number;
  /** Moves store-authoritative time forward by `ms`. */
  advance(ms: number): void | Promise<void>;
  /** Advances authoritative time after the next commit first reads it and before publication. */
  advanceDuringCommit(ms: number): void;
  /** Releases the backend. Idempotent. Afterwards every method refuses with `closed`. */
  close(signal: AbortSignal): Promise<void>;
}
export type StoreFactory = (signal: AbortSignal, limits: StoreSuiteLimits) => Promise<StoreFixture>;

class StoreContractError extends Error {}
function fail(label: string): never {
  throw new StoreContractError(`Store contract case failed: ${label}`);
}
function expect(ok: boolean, label = 'core contract'): void {
  if (!ok) fail(label);
}
async function refuses(
  label: string,
  call: (signal: AbortSignal) => Promise<unknown>,
  signal: AbortSignal,
  code: ErrorCode,
): Promise<void> {
  try {
    await expectRefusal(call, signal, code);
  } catch (error) {
    fail(`${label} (${error instanceof Error ? error.message : 'refusal check failed'})`);
  }
}
const defaultLimits: StoreSuiteLimits = {
  page: 50,
  replayMs: 3_600_000,
  snapshotBytes: 131072,
  depth: 12,
};
async function withFixture(
  factory: StoreFactory,
  signal: AbortSignal,
  limits: Partial<StoreSuiteLimits>,
  body: (fixture: StoreFixture) => Promise<void>,
): Promise<void> {
  const fixture = await factory(signal, { ...defaultLimits, ...limits });
  try {
    await body(fixture);
  } finally {
    await fixture.close(signal);
  }
}
async function digestOf(value: number, signal: AbortSignal): Promise<string> {
  return commandDigest({ value }, signal);
}
/** A commit that creates or updates each key once, with one fact and optional due entry each. */
function changeOf(
  name: string,
  digest: string,
  entries: readonly (readonly [EntityKey, number])[],
  dueAt: number | null = null,
): ChangeSet {
  return {
    operation: { namespace: 'suite', target: entries[0]![0], key: id(name) },
    digest,
    guards: entries.map(([key, expected]) => ({ key, expected })),
    writes: entries.map(([key]) => ({
      key,
      schemaVersion: 1,
      value: { held: 1, nested: { n: 1 } },
    })),
    facts: entries.map(([key]) => ({
      key,
      type: 'stock.held',
      schemaVersion: 1,
      payload: { quantity: 1 },
    })),
    due: dueAt === null ? [] : entries.map(([key]) => ({ queue: 'expiry', key, dueAt })),
    result: { reserved: entries.length },
  };
}
/** A comparable summary of everything a commit can change for `keys` in one tenant. */
async function state(
  fixture: StoreFixture,
  ctx: Context,
  keys: readonly EntityKey[],
  change: ChangeSet,
  signal: AbortSignal,
): Promise<string> {
  const versions: (number | null)[] = [];
  for (const key of keys)
    versions.push((await fixture.second.load(ctx, key, signal))?.version ?? null);
  const receipt = await fixture.second.receipt(ctx, change.operation, signal);
  const events = await fixture.reader.read(ctx, null, 50, signal);
  const due = await fixture.second.due(ctx, { queue: 'expiry' }, signal);
  return JSON.stringify([
    versions,
    receipt?.eventIds ?? null,
    events.items.map((e) => e.eventId),
    due.items,
  ]);
}
/** Runs `call` and requires that it leaves the tenant state unchanged. */
async function noEffect(
  label: string,
  fixture: StoreFixture,
  ctx: Context,
  keys: readonly EntityKey[],
  change: ChangeSet,
  signal: AbortSignal,
  call: () => Promise<void>,
): Promise<void> {
  const before = await state(fixture, ctx, keys, change, signal);
  await call();
  expect(before === (await state(fixture, ctx, keys, change, signal)), `${label}: state unchanged`);
}
const shop: Context = { tenant: id('shop'), correlation: id('run') };
const otherShop: Context = { tenant: id('other'), correlation: id('run') };
const keyA: EntityKey = { kind: 'stock', id: 'A' };
const keyB: EntityKey = { kind: 'stock', id: 'B' };
type Case = readonly [
  string,
  Partial<StoreSuiteLimits>,
  (fixture: StoreFixture, signal: AbortSignal) => Promise<void>,
];
const cases: readonly Case[] = [
  [
    'pre-abort',
    {},
    async (f, signal) => {
      const change = changeOf('pre_abort', await digestOf(1, signal), [[keyA, 0]], 0);
      const aborted = AbortSignal.abort();
      await noEffect('pre-abort', f, shop, [keyA], change, signal, async () => {
        await refuses('pre-abort: load', (s) => f.first.load(shop, keyA, s), aborted, 'aborted');
        await refuses(
          'pre-abort: receipt',
          (s) => f.first.receipt(shop, change.operation, s),
          aborted,
          'aborted',
        );
        await refuses(
          'pre-abort: due',
          (s) => f.first.due(shop, { queue: 'expiry' }, s),
          aborted,
          'aborted',
        );
        await refuses(
          'pre-abort: commit',
          (s) => f.first.commit(shop, change, s),
          aborted,
          'aborted',
        );
        await refuses(
          'pre-abort: read',
          (s) => f.reader.read(shop, null, 1, s),
          aborted,
          'aborted',
        );
      });
    },
  ],
  [
    'abort during wait',
    {},
    async (f, signal) => {
      // A store may finish before it observes the abort. If it refuses, the code is `aborted`
      // and a commit leaves nothing behind; if it completes, the commit is wholly visible.
      async function during(label: string, call: (s: AbortSignal) => Promise<unknown>) {
        const controller = new AbortController();
        const pending = call(controller.signal);
        controller.abort();
        try {
          await pending;
          return true;
        } catch (error) {
          expect(
            error instanceof CommerceError && error.code === 'aborted',
            `abort during wait: ${label} refuses with aborted`,
          );
          return false;
        }
      }
      const change = changeOf('abort_wait', await digestOf(1, signal), [[keyA, 0]], 0);
      await during('load', (s) => f.first.load(shop, keyA, s));
      await during('receipt', (s) => f.first.receipt(shop, change.operation, s));
      await during('due', (s) => f.first.due(shop, { queue: 'expiry' }, s));
      await during('read', (s) => f.reader.read(shop, null, 1, s));
      const before = await state(f, shop, [keyA], change, signal);
      const done = await during('commit', (s) => f.first.commit(shop, change, s));
      const after = await state(f, shop, [keyA], change, signal);
      if (done) {
        expect(
          (await f.second.receipt(shop, change.operation, signal)) !== null &&
            (await f.second.load(shop, keyA, signal))?.version === 1 &&
            (await f.reader.read(shop, null, 50, signal)).items.length === 1,
          'abort during wait: completed commit is wholly visible',
        );
      } else expect(before === after, 'abort during wait: refused commit has no effect');
    },
  ],
  [
    'depth counts from each stored value, not the change envelope',
    { depth: 4 },
    async (f, signal) => {
      const nest = (levels: number): JsonObject =>
        levels === 0 ? { leaf: 1 } : { next: nest(levels - 1) };
      const withValue = async (name: string, value: JsonObject): Promise<ChangeSet> => {
        const change = changeOf(name, await digestOf(1, signal), [[keyA, 0]]);
        return { ...change, writes: [{ ...change.writes[0]!, value }] };
      };
      // nest(3) has its leaf number at depth 4: the deepest a value may go.
      const deep = await withValue('too_deep', nest(4));
      await noEffect('depth', f, shop, [keyA], deep, signal, () =>
        refuses(
          'depth: a value one level too deep refuses with capacity',
          (s) => f.first.commit(shop, deep, s),
          signal,
          'capacity',
        ),
      );
      const ok = await f.first.commit(shop, await withValue('at_limit', nest(3)), signal);
      expect(ok.revisions.length === 1, 'depth: a value exactly at the limit commits');
    },
  ],
  [
    'capacity failure rolls back all writes',
    { snapshotBytes: 1024 },
    async (f, signal) => {
      const change = changeOf(
        'too_large',
        await digestOf(1, signal),
        [
          [keyA, 0],
          [keyB, 0],
        ],
        0,
      );
      const large: ChangeSet = {
        ...change,
        writes: [
          change.writes[0]!,
          { key: keyB, schemaVersion: 1, value: { blob: 'x'.repeat(2048) } },
        ],
      };
      await noEffect('capacity rollback', f, shop, [keyA, keyB], large, signal, () =>
        refuses(
          'capacity rollback: oversized snapshot refuses with capacity',
          (s) => f.first.commit(shop, large, s),
          signal,
          'capacity',
        ),
      );
      const ok = await f.first.commit(shop, change, signal);
      expect(ok.revisions.length === 2, 'capacity rollback: store stays usable');
    },
  ],
  [
    'defensive copies',
    {},
    async (f, signal) => {
      const change = changeOf('copies', await digestOf(1, signal), [[keyA, 0]], 0);
      const input = structuredClone(change) as { -readonly [K in keyof ChangeSet]: ChangeSet[K] };
      const receipt = await f.first.commit(shop, input, signal);
      // Mutating the request after the commit must not change what is stored.
      (input.writes[0]!.value as { held: number }).held = 50;
      (input.facts[0]!.payload as { quantity: number }).quantity = 50;
      (input.result as { reserved: number }).reserved = 50;
      (receipt.result as { reserved: number }).reserved = 99;
      (receipt.eventIds as string[]).push('forged');
      const stored = await f.second.receipt(shop, change.operation, signal);
      expect(
        stored?.result.reserved === 1 && stored.eventIds.length === 1,
        'defensive copies: commit receipt and request are detached',
      );
      (stored!.result as { reserved: number }).reserved = 99;
      expect(
        (await f.second.receipt(shop, change.operation, signal))?.result.reserved === 1,
        'defensive copies: receipt result is detached',
      );
      const row = await f.first.load(shop, keyA, signal);
      expect(row?.value.held === 1, 'defensive copies: stored request is detached');
      (row!.value as { held: number }).held = 99;
      (row!.value.nested as { n: number }).n = 99;
      const again = await f.first.load(shop, keyA, signal);
      expect(
        again?.value.held === 1 && (again.value.nested as { n: number }).n === 1,
        'defensive copies: load result is detached',
      );
      const page = await f.reader.read(shop, null, 1, signal);
      (page.items[0]!.payload as { quantity: number }).quantity = 99;
      (page.items as unknown[]).length = 0;
      expect(
        (await f.reader.read(shop, null, 1, signal)).items[0]?.payload.quantity === 1,
        'defensive copies: read result is detached',
      );
      const due = await f.first.due(shop, { queue: 'expiry' }, signal);
      (due.items[0] as { id: string }).id = 'Z';
      expect(
        (await f.first.due(shop, { queue: 'expiry' }, signal)).items[0]?.id === 'A',
        'defensive copies: due result is detached',
      );
    },
  ],
  [
    'cleanup and close',
    {},
    async (f, signal) => {
      const change = changeOf('close', await digestOf(1, signal), [[keyA, 0]]);
      await f.first.commit(shop, change, signal);
      await f.close(signal);
      await f.close(signal);
      for (const [name, store] of [
        ['first', f.first],
        ['second', f.second],
      ] as const) {
        await refuses(`close: ${name}.load`, (s) => store.load(shop, keyA, s), signal, 'closed');
        await refuses(
          `close: ${name}.receipt`,
          (s) => store.receipt(shop, change.operation, s),
          signal,
          'closed',
        );
        await refuses(
          `close: ${name}.due`,
          (s) => store.due(shop, { queue: 'expiry' }, s),
          signal,
          'closed',
        );
        await refuses(
          `close: ${name}.commit`,
          (s) => store.commit(shop, change, s),
          signal,
          'closed',
        );
      }
      await refuses('close: reader.read', (s) => f.reader.read(shop, null, 1, s), signal, 'closed');
    },
  ],
  [
    'envelope validation',
    {},
    async (f, signal) => {
      const digest = await digestOf(1, signal);
      const both = changeOf('envelope', digest, [
        [keyA, 0],
        [keyB, 0],
      ]);
      const invalid: readonly [string, ChangeSet][] = [
        ['write without guard', { ...both, guards: [both.guards[0]!] }],
        ['write without fact', { ...both, facts: [both.facts[0]!] }],
        ['fact without write', { ...both, writes: [both.writes[0]!], guards: both.guards }],
        ['no writes', { ...both, writes: [], facts: [] }],
        ['duplicate guard', { ...both, guards: [...both.guards, both.guards[0]!] }],
        ['malformed digest', { ...both, digest: 'not-a-digest' }],
        [
          'due entry without guard',
          {
            ...both,
            due: [{ queue: 'expiry', key: { kind: 'stock', id: 'C' }, dueAt: 0 }],
          },
        ],
      ];
      for (const [label, change] of invalid)
        await noEffect(`envelope: ${label}`, f, shop, [keyA, keyB], change, signal, () =>
          refuses(
            `envelope: ${label} refuses with invalid`,
            (s) => f.first.commit(shop, change, s),
            signal,
            'invalid',
          ),
        );
    },
  ],
  [
    'tenant isolation of receipts and due entries',
    {},
    async (f, signal) => {
      const change = changeOf('isolated', await digestOf(1, signal), [[keyA, 0]], 0);
      await f.first.commit(shop, change, signal);
      expect(
        (await f.second.receipt(otherShop, change.operation, signal)) === null,
        'tenant isolation: receipt is invisible to another tenant',
      );
      expect(
        (await f.second.due(otherShop, { queue: 'expiry' }, signal)).items.length === 0,
        'tenant isolation: due entry is invisible to another tenant',
      );
      expect(
        (await f.second.load(otherShop, keyA, signal)) === null,
        'tenant isolation: snapshot is invisible to another tenant',
      );
      expect(
        (await f.reader.read(otherShop, null, 10, signal)).items.length === 0,
        'tenant isolation: events are invisible to another tenant',
      );
      // The same operation key in another tenant is a new command, not a replay or conflict.
      const theirs = await f.second.commit(
        otherShop,
        { ...change, digest: await digestOf(2, signal) },
        signal,
      );
      expect(
        theirs.digest !== change.digest &&
          (await f.first.receipt(shop, change.operation, signal))?.digest === change.digest,
        'tenant isolation: operation keys are tenant-scoped',
      );
    },
  ],
  [
    'cursor scope validation',
    {},
    async (f, signal) => {
      const change = changeOf(
        'cursors',
        await digestOf(1, signal),
        [
          [keyA, 0],
          [keyB, 0],
        ],
        0,
      );
      await f.first.commit(shop, change, signal);
      await f.first.commit(otherShop, change, signal);
      const events = await f.reader.read(shop, null, 1, signal);
      const due = await f.first.due(shop, { queue: 'expiry', limit: 1 }, signal);
      expect(events.next !== null && due.next !== null, 'cursor scope: pages have next cursors');
      await refuses(
        'cursor scope: event cursor from another tenant refuses with invalid',
        (s) => f.reader.read(otherShop, events.next, 1, s),
        signal,
        'invalid',
      );
      await refuses(
        'cursor scope: due cursor from another tenant refuses with invalid',
        (s) => f.second.due(otherShop, { queue: 'expiry', after: due.next }, s),
        signal,
        'invalid',
      );
      await refuses(
        'cursor scope: due cursor from another queue refuses with invalid',
        (s) => f.second.due(shop, { queue: 'other_queue', after: due.next }, s),
        signal,
        'invalid',
      );
      await refuses(
        'cursor scope: due cursor used as an event cursor refuses with invalid',
        (s) => f.reader.read(shop, due.next, 1, s),
        signal,
        'invalid',
      );
      await refuses(
        'cursor scope: event cursor used as a due cursor refuses with invalid',
        (s) => f.second.due(shop, { queue: 'expiry', after: events.next }, s),
        signal,
        'invalid',
      );
      await refuses(
        'cursor scope: forged cursor refuses with invalid',
        (s) => f.reader.read(shop, 'forged', 1, s),
        signal,
        'invalid',
      );
    },
  ],
  [
    'bounded catch-up',
    { page: 3 },
    async (f, signal) => {
      const keys = ['A', 'B', 'C', 'D'].map((k) => ({ kind: 'stock', id: k }));
      const change = changeOf(
        'batch',
        await digestOf(1, signal),
        keys.map((k) => [k, 0] as const),
        0,
      );
      await f.first.commit(shop, change, signal);
      for (const limit of [0, 4, -1, 1.5])
        await refuses(
          `bounded catch-up: read limit ${limit} refuses with invalid`,
          (s) => f.reader.read(shop, null, limit, s),
          signal,
          'invalid',
        );
      await refuses(
        'bounded catch-up: due limit above page refuses with invalid',
        (s) => f.first.due(shop, { queue: 'expiry', limit: 4 }, s),
        signal,
        'invalid',
      );
      const head = await f.reader.read(shop, null, 3, signal);
      expect(head.items.length === 3 && head.next !== null, 'bounded catch-up: first event page');
      const tail = await f.reader.read(shop, head.next, 3, signal);
      expect(
        tail.items.length === 1 && tail.next === null && tail.checkpoint !== null,
        'bounded catch-up: last event page',
      );
      const due = await f.first.due(shop, { queue: 'expiry' }, signal);
      expect(
        due.items.length === 3 && due.next !== null,
        'bounded catch-up: default due page is bounded by the page limit',
      );
    },
  ],
  [
    'receipt replay-window expiry',
    { replayMs: 1000 },
    async (f, signal) => {
      const change = changeOf('replay', await digestOf(1, signal), [[keyA, 0]]);
      const original = await f.first.commit(shop, change, signal);
      await f.advance(999);
      expect(
        (await f.second.receipt(shop, change.operation, signal)) !== null,
        'replay window: receipt visible before the window ends',
      );
      const replay = await f.second.commit(shop, change, signal);
      expect(
        replay.eventIds.join() === original.eventIds.join(),
        'replay window: replay inside the window returns the original receipt',
      );
      await f.advance(1);
      expect(
        (await f.second.receipt(shop, change.operation, signal)) === null,
        'replay window: receipt expires at committedAt + replayMs',
      );
      await refuses(
        'replay window: stale replay after expiry refuses with conflict',
        (s) => f.first.commit(shop, change, s),
        signal,
        'conflict',
      );
      expect(
        (await f.first.load(shop, keyA, signal))?.version === 1 &&
          (await f.reader.read(shop, null, 10, signal)).items.length === 1,
        'replay window: snapshot and events survive receipt expiry',
      );
    },
  ],
  [
    'half-open validity window',
    {},
    async (f, signal) => {
      const start = f.now();
      const early = {
        ...changeOf('early', await digestOf(1, signal), [[keyA, 0]]),
        validFrom: start + 10,
      };
      await noEffect('validity: before validFrom', f, shop, [keyA], early, signal, () =>
        refuses(
          'validity: now < validFrom refuses with expired',
          (s) => f.first.commit(shop, early, s),
          signal,
          'expired',
        ),
      );
      await f.advance(10);
      const at = f.now();
      expect(at === start + 10, 'validity: advance moves store time');
      const late = { ...changeOf('late', await digestOf(2, signal), [[keyA, 0]]), validUntil: at };
      await noEffect('validity: at validUntil', f, shop, [keyA], late, signal, () =>
        refuses(
          'validity: now === validUntil refuses with expired',
          (s) => f.first.commit(shop, late, s),
          signal,
          'expired',
        ),
      );
      const crossing = {
        ...early,
        validUntil: at + 1,
        due: [{ queue: 'expiry', key: keyA, dueAt: at }],
      };
      await noEffect(
        'validity: deadline crosses during commit',
        f,
        shop,
        [keyA],
        crossing,
        signal,
        async () => {
          f.advanceDuringCommit(1);
          await refuses(
            'validity: publication checks the deadline',
            (s) => f.first.commit(shop, crossing, s),
            signal,
            'expired',
          );
        },
      );
      const exact = await f.first.commit(shop, { ...early, validUntil: f.now() + 1 }, signal);
      expect(
        exact.revisions[0]?.expected === 1,
        'validity: now === validFrom and now < validUntil is accepted',
      );
    },
  ],
];
/**
 * Conformance suite for CommerceStore and its EventReader. Calls `factory` once per case with
 * the limits that case needs, and closes each fixture. Covers atomic commits across two clients,
 * replay and idempotency, version conflicts, due paging and cursor scope, pre-abort and abort
 * during wait on every method, capacity rollback, defensive copies, close, envelope validation,
 * tenant isolation of state, receipts, due entries and cursors, bounded catch-up, receipt
 * replay-window expiry and the half-open validity window [validFrom, validUntil).
 */
export async function testCommerceStore(factory: StoreFactory, signal: AbortSignal): Promise<void> {
  await withFixture(factory, signal, {}, (fixture) => coreContract(fixture, signal));
  for (const [name, limits, run] of cases)
    await withFixture(factory, signal, limits, async (fixture) => {
      try {
        await run(fixture, signal);
      } catch (error) {
        if (error instanceof StoreContractError) throw error;
        fail(
          `${name} (unexpected ${error instanceof CommerceError ? error.code : 'untyped'} error)`,
        );
      }
    });
}
async function coreContract(fixture: StoreFixture, signal: AbortSignal): Promise<void> {
  const { first, second, reader } = fixture;
  const ctx: Context = { tenant: id('shop'), correlation: id('run') };
  const other: Context = { ...ctx, tenant: id('other') };
  const a = { kind: 'stock', id: 'A' },
    b = { kind: 'stock', id: 'B' };
  const digest = await commandDigest({ qty: 1 }, signal);
  const change: ChangeSet = {
    operation: { namespace: 'reserve', target: a, key: id('request') },
    digest,
    guards: [a, b].map((key) => ({ key, expected: 0 })),
    writes: [a, b].map((key) => ({ key, schemaVersion: 1, value: { held: 1 } })),
    facts: [a, b].map((key) => ({
      key,
      type: 'stock.held',
      schemaVersion: 1,
      payload: { quantity: 1 },
    })),
    due: [{ queue: 'expiry', key: a, dueAt: 0 }],
    result: { reserved: 2 },
  };
  const results = await Promise.allSettled([
    first.commit(ctx, change, signal),
    second.commit(ctx, { ...change, operation: { ...change.operation, key: id('other') } }, signal),
  ]);
  expect(results.filter((r) => r.status === 'fulfilled').length === 1);
  const won = results.find((r) => r.status === 'fulfilled');
  if (won?.status !== 'fulfilled') throw Error('Missing receipt');
  expect(
    results.some(
      (r) =>
        r.status === 'rejected' &&
        r.reason instanceof CommerceError &&
        r.reason.code === 'conflict',
    ),
  );
  const replay = { ...change, operation: won.value.operation };
  const again = await first.commit(ctx, replay, signal);
  expect(again.eventIds.join() === won.value.eventIds.join());
  let conflict = false;
  try {
    await second.commit(
      ctx,
      { ...replay, digest: await commandDigest({ qty: 2 }, signal) },
      signal,
    );
  } catch (e) {
    conflict = e instanceof CommerceError && e.code === 'idempotency';
  }
  expect(conflict);
  expect((await second.load(ctx, b, signal))?.version === 1);
  expect((await second.load(other, a, signal)) === null);
  expect((await first.receipt(ctx, replay.operation, signal))?.digest === digest);
  const page = await reader.read(ctx, null, 1, signal);
  expect(page.items.length === 1 && page.next !== null);
  expect((await reader.read(ctx, page.next, 1, signal)).items[0]?.sequence === 2);
  expect((await reader.read(other, null, 5, signal)).items.length === 0);
  expect((await first.due(ctx, { queue: 'expiry' }, signal)).items[0]?.id === 'A');
  const update: ChangeSet = {
    ...replay,
    due: [a, b].map((key) => ({ queue: 'expiry', key, dueAt: 0 })),
    operation: { ...replay.operation, key: id('update') },
    guards: [
      { key: a, expected: 1 },
      { key: b, expected: 1 },
    ],
  };
  const [left, right] = await Promise.all([
    first.commit(ctx, update, signal),
    second.commit(ctx, update, signal),
  ]);
  expect(left.eventIds.join() === right.eventIds.join());
  const stale: ChangeSet = {
    ...update,
    operation: { ...update.operation, key: id('stale') },
    guards: [
      { key: a, expected: 2 },
      { key: b, expected: 1 },
    ],
  };
  let rejected = false;
  try {
    await first.commit(ctx, stale, signal);
  } catch (e) {
    rejected = e instanceof CommerceError && e.code === 'conflict';
  }
  expect(rejected);
  expect((await first.load(ctx, a, signal))?.version === 2);
  expect((await first.receipt(ctx, stale.operation, signal)) === null);
  const tail = await reader.read(ctx, page.next, 10, signal);
  expect(tail.items.length === 3 && tail.next === null && tail.checkpoint !== null);
  expect((await reader.read(ctx, tail.checkpoint, 1, signal)).items.length === 0);
  const due = await first.due(ctx, { queue: 'expiry', limit: 1 }, signal);
  expect(due.items.length === 1 && due.items[0]?.id === a.id && due.next !== null);
  for (const [scope, queue] of [
    [ctx, 'other_queue'],
    [other, 'expiry'],
  ] as const) {
    let invalid = false;
    try {
      await second.due(scope, { queue, after: due.next }, signal);
    } catch (error) {
      invalid = error instanceof CommerceError && error.code === 'invalid';
    }
    expect(invalid);
  }
  await first.commit(
    ctx,
    {
      ...update,
      operation: { ...update.operation, key: id('unschedule') },
      guards: [{ key: a, expected: 2 }],
      writes: [change.writes[0]!],
      facts: [change.facts[0]!],
      due: [{ queue: 'expiry', key: a, dueAt: null }],
    },
    signal,
  );
  const rest = await second.due(ctx, { queue: 'expiry', after: due.next, limit: 1 }, signal);
  expect(rest.items.length === 1 && rest.items[0]?.id === b.id && rest.next === null);
  const checkpoint = (await reader.read(ctx, tail.checkpoint, 10, signal)).checkpoint;
  expect(checkpoint !== null);
  for (const validity of [{ validUntil: 0 }, { validFrom: Number.MAX_SAFE_INTEGER }]) {
    const attempt: ChangeSet = {
      ...update,
      ...validity,
      operation: { ...update.operation, key: id('outside_window') },
      guards: [
        { key: a, expected: 3 },
        { key: b, expected: 2 },
      ],
      due: [{ queue: 'expiry', key: b, dueAt: null }],
    };
    let expired = false;
    try {
      await first.commit(ctx, attempt, signal);
    } catch (error) {
      expired = error instanceof CommerceError && error.code === 'expired';
    }
    expect(expired);
    expect((await second.load(ctx, a, signal))?.version === 3);
    expect((await second.load(ctx, b, signal))?.version === 2);
    expect((await second.receipt(ctx, attempt.operation, signal)) === null);
    expect((await reader.read(ctx, checkpoint, 1, signal)).items.length === 0);
    const pending = await second.due(ctx, { queue: 'expiry' }, signal);
    expect(pending.items.length === 1 && pending.items[0]?.id === b.id);
  }
  const expiredReplay = await second.commit(ctx, { ...update, validUntil: 0 }, signal);
  expect(expiredReplay.eventIds.join() === left.eventIds.join());
  expect((await reader.read(ctx, checkpoint, 1, signal)).items.length === 0);
}
export async function testEventReader(
  reader: EventReader,
  ctx: Context,
  signal: AbortSignal,
): Promise<void> {
  const first = await reader.read(ctx, null, 1, signal);
  expect(first.items.length === 1 && first.next !== null);
  const next = await reader.read(ctx, first.next, 1, signal);
  expect(next.items[0]?.sequence === (first.items[0]?.sequence ?? 0) + 1);
}
