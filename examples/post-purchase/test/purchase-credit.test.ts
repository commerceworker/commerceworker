import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commandDigest } from '@commerce-primitives/events';
import { MemoryCommerceStore } from '@commerce-primitives/events/testing';
import { type Context, id } from '@commerce-primitives/util';
import { ManualClock } from '@commerce-primitives/util/testing';
import {
  type CreditAuthority,
  type CreditDecision,
  cancelCredit,
  requestCredit,
} from '../purchase-credit.ts';

const request = {
  account: 'buyer',
  purchaseOrder: 'po1',
  revision: 1,
  netDays: 30,
  quoteDigest: 'a'.repeat(64),
  currency: 'USD',
  minor: '7000',
};

test('reservation and release use the ERP status observed at validation', async () => {
  await using store = new MemoryCommerceStore(new ManualClock());
  const ctx: Context = { tenant: id('buyer'), correlation: id('test') };
  const signal = new AbortController().signal;
  function decision(digest: string, first: CreditDecision['status']): CreditDecision {
    let reads = 0;
    return {
      digest,
      get status() {
        return ++reads === 1 ? first : 'approved';
      },
    };
  }
  const authority: CreditAuthority = {
    lookup: async () => null,
    reserve: async (scope, key, input, s) =>
      decision(await commandDigest([scope.tenant, key, input], s), 'declined'),
    release: async (_scope, _key, digest) => decision(digest, 'released'),
  };
  const result = await requestCredit(store, authority, ctx, request, signal);
  assert.equal(result.status, 'declined');
  const released = await cancelCredit(store, authority, ctx, result.requestId, signal);
  assert.equal(released.status, 'released');
  assert.equal(
    (await store.load(ctx, { kind: 'credit_request', id: result.requestId }, signal))?.value
      .releaseStatus,
    'released',
  );
  assert.deepEqual((await store.due(ctx, { queue: 'credit_release' }, signal)).items, []);
});

test('credit reservation and release keep the tenant that started each operation', async () => {
  await using store = new MemoryCommerceStore(new ManualClock());
  const original: Context = { tenant: id('shop'), correlation: id('checkout') };
  const other: Context = { tenant: id('other'), correlation: id('next') };
  const caller = { ...original };
  const signal = new AbortController().signal;
  const authority: CreditAuthority = {
    lookup: async (scope) => {
      assert.deepEqual(scope, original);
      return null;
    },
    reserve: async (scope, key, input, s) => {
      assert.deepEqual(scope, original);
      return { digest: await commandDigest([scope.tenant, key, input], s), status: 'approved' };
    },
    release: async (scope, _key, digest) => {
      assert.deepEqual(scope, original);
      return { digest, status: 'released' };
    },
  };
  const reservation = requestCredit(store, authority, caller, request, signal);
  Object.assign(caller, other);
  const { requestId } = await reservation;
  Object.assign(caller, original);
  const release = cancelCredit(store, authority, caller, requestId, signal);
  Object.assign(caller, other);
  assert.equal((await release).status, 'released');
  const target = { kind: 'credit_request', id: requestId };
  assert.equal((await store.load(original, target, signal))?.value.releaseStatus, 'released');
  assert.deepEqual((await store.read(other, null, 10, signal)).items, []);
});

test('release retries verify the stored terms and purchase identity before contacting the ERP', async () => {
  await using store = new MemoryCommerceStore(new ManualClock());
  const ctx: Context = { tenant: id('shop'), correlation: id('release') };
  const signal = new AbortController().signal;
  const authority: CreditAuthority = {
    lookup: async () => null,
    reserve: async (scope, key, terms, s) => ({
      digest: await commandDigest([scope.tenant, key, terms], s),
      status: 'approved',
    }),
    release: async () => {
      throw Error('ERP offline');
    },
  };
  const { requestId, digest } = await requestCredit(store, authority, ctx, request, signal);
  const cancel = () => cancelCredit(store, authority, ctx, requestId, signal);
  await assert.rejects(cancel(), /ERP offline/);
  let releases = 0;
  authority.release = async () => {
    releases++;
    return { digest, status: 'released' };
  };
  const load = store.load.bind(store);
  const anotherPO = { ...request, purchaseOrder: 'po2' };
  const checkpoint = (await store.read(ctx, null, 10, signal)).checkpoint;
  for (const changed of [
    { request: { ...request, minor: '1' }, digest, releaseStatus: 'pending' },
    {
      request: anotherPO,
      releaseStatus: 'pending',
      digest: await commandDigest([ctx.tenant, requestId, anotherPO], signal),
    },
    { request, digest: '0'.repeat(64), releaseStatus: 'released' },
  ]) {
    store.load = async (...args) => {
      const row = await load(...args);
      return row && { ...row, value: { ...row.value, ...changed } };
    };
    await assert.rejects(cancel(), { code: 'invalid' });
    assert.equal(releases, 0);
  }
  store.load = load;
  assert.deepEqual((await store.read(ctx, checkpoint, 10, signal)).items, []);
  assert.deepEqual((await store.due(ctx, { queue: 'credit_release' }, signal)).items, [
    { kind: 'credit_request', id: requestId },
  ]);
  assert.equal((await cancel()).status, 'released');
  assert.equal(releases, 1);
});

test('reservation recovery verifies local terms before and after ERP lookup', async () => {
  await using store = new MemoryCommerceStore(new ManualClock());
  const ctx: Context = { tenant: id('shop'), correlation: id('retry') };
  const signal = new AbortController().signal;
  let decision: CreditDecision | null = null;
  let lookups = 0;
  let reservations = 0;
  const authority: CreditAuthority = {
    lookup: async () => {
      lookups++;
      return decision;
    },
    reserve: async (scope, key, terms, s) => {
      reservations++;
      decision = { digest: await commandDigest([scope.tenant, key, terms], s), status: 'approved' };
      throw Error('Lost approval');
    },
    release: async () => assert.fail('Unexpected release'),
  };
  const retry = () => requestCredit(store, authority, ctx, request, signal);
  await assert.rejects(retry(), /Lost approval/);
  const load = store.load.bind(store);
  for (const corruptRead of [1, 2]) {
    let reads = 0;
    lookups = 0;
    store.load = async (...args) => {
      const row = await load(...args);
      return row && ++reads === corruptRead
        ? { ...row, value: { ...row.value, request: { ...request, netDays: 90 } } }
        : row;
    };
    await assert.rejects(retry(), { code: 'invalid' });
    assert.equal(lookups, corruptRead - 1);
  }
  store.load = load;
  assert.equal((await retry()).status, 'approved');
  assert.equal(reservations, 1);
});
