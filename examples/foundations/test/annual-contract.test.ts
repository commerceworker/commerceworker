import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CommerceStore } from '@commerceworker/events';
import { MemoryCommerceStore } from '@commerceworker/events/testing';
import { id } from '@commerceworker/util';
import { ManualClock } from '@commerceworker/util/testing';
import { bookSignedContract, recordDecision } from '../annual-contract.ts';

test('annual booking requires current decisions and survives repeated delivery', async () => {
  await using store = new MemoryCommerceStore(new ManualClock());
  const ctx = { tenant: id<'tenant'>('bank'), correlation: id<'correlation'>('deal') };
  const signal = new AbortController().signal;
  const terms = { contract: 'contract1', revision: 'v1', annualUsd: '120000' };
  const book = (client: CommerceStore = store) =>
    bookSignedContract(client, ctx, terms, 'signed1', signal);
  function decide(role: 'ciso' | 'compliance' | 'procurement', approved: boolean, expected = 0) {
    return recordDecision(
      store,
      { ctx, expected, key: id(`decision_${expected}`) },
      terms,
      { role, approved, reviewer: role, evidence: 'record1' },
      signal,
    );
  }
  await Promise.all([decide('ciso', true), decide('compliance', true)]);
  await assert.rejects(book(), { code: 'invalid' });
  await decide('procurement', false);
  await assert.rejects(book(), { code: 'invalid' });
  await decide('procurement', true, 1);
  for (const changed of [
    { ...terms, revision: 'v2' },
    { ...terms, annualUsd: '130000' },
  ]) {
    await assert.rejects(bookSignedContract(store, ctx, changed, 'signed1', signal), {
      code: 'invalid',
    });
  }
  await assert.rejects(
    bookSignedContract(store, { ...ctx, tenant: id('other') }, terms, 'signed1', signal),
    { code: 'invalid' },
  );

  const concurrent: CommerceStore = {
    load: store.load.bind(store),
    due: store.due.bind(store),
    receipt: store.receipt.bind(store),
    async commit(scope, change, s) {
      await decide('procurement', false, 2);
      return store.commit(scope, change, s);
    },
  };
  await assert.rejects(book(concurrent), { code: 'conflict' });
  assert.equal(await store.load(ctx, { kind: 'annual_booking', id: terms.contract }, signal), null);
  await decide('procurement', true, 3);
  await Promise.all([book(), book()]);
  await book();
  await assert.rejects(bookSignedContract(store, ctx, terms, 'different', signal), {
    code: 'idempotency',
  });
  await assert.rejects(decide('ciso', false, 1), { code: 'conflict' });
  const events = (await store.read(ctx, null, 20, signal)).items.filter(
    (e) => e.type === 'annual_contract.booked',
  );
  assert.equal(events.length, 1);
  assert.deepEqual(events[0]?.payload, {
    contract: terms.contract,
    revision: 'v1',
    currency: 'USD',
    minor: '12000000',
    signature: 'signed1',
  });
});

test('malformed terms, decisions and references are rejected as invalid', async () => {
  await using store = new MemoryCommerceStore(new ManualClock());
  const ctx = { tenant: id<'tenant'>('bank'), correlation: id<'correlation'>('deal') };
  const signal = new AbortController().signal;
  const terms = { contract: 'contract1', revision: 'v1', annualUsd: '120000' };
  const command = { ctx, expected: 0, key: id<'command'>('decision') };
  const decision = { role: 'ciso', approved: true, reviewer: 'ciso', evidence: 'record1' } as const;
  for (const bad of [
    null,
    { ...terms, contract: 'not valid' },
    { ...terms, annualUsd: 120000 },
    { ...terms, extra: 1 },
  ]) {
    await assert.rejects(recordDecision(store, command, bad as never, decision, signal), {
      code: 'invalid',
    });
  }
  for (const bad of [
    { ...decision, role: 'cfo' },
    { ...decision, approved: 'yes' },
    { ...decision, reviewer: '' },
    null,
  ]) {
    await assert.rejects(recordDecision(store, command, terms, bad as never, signal), {
      code: 'invalid',
    });
  }
  await assert.rejects(bookSignedContract(store, ctx, terms, 'bad ref', signal), {
    code: 'invalid',
  });
  await assert.rejects(bookSignedContract(store, ctx, terms, 'signed1', AbortSignal.abort()), {
    code: 'aborted',
  });
});
