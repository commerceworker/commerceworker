export * from '../testing/memory-commerce-store.ts';
export * from '../testing/memory-event-reader.ts';

import { CommerceError, type Context, id } from '@commerce-primitives/util';
import { type ChangeSet, type CommerceStore, commandDigest, type EventReader } from './index.ts';

export interface StoreFixture {
  readonly first: CommerceStore;
  readonly second: CommerceStore;
  readonly reader: EventReader;
}
export type StoreFactory = (signal: AbortSignal) => Promise<StoreFixture>;
function expect(ok: boolean): void {
  if (!ok) throw new Error('Store contract failed');
}
export async function testCommerceStore(factory: StoreFactory, signal: AbortSignal): Promise<void> {
  const { first, second, reader } = await factory(signal);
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
