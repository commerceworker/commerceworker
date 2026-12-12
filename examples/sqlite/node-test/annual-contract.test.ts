import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { id } from '@commerce-primitives/util';
import { bookSignedContract, recordDecision } from '../../foundations/annual-contract.ts';
import { SqliteCommerceStore } from '../sqlite-store.ts';

test('reopening a bank contract and replaying its signature preserves the booking', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'annual-contract-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'contracts.sqlite');
  const terms = { contract: 'bank1', revision: 'signed_v1', annualUsd: '120000' };
  const ctx = { tenant: id<'tenant'>('rampart'), correlation: id<'correlation'>('review') };
  const signal = new AbortController().signal;
  {
    await using first = new SqliteCommerceStore(path);
    await using second = new SqliteCommerceStore(path);
    await Promise.all(
      (['ciso', 'procurement', 'compliance'] as const).map((role) =>
        recordDecision(
          role === 'ciso' ? first : second,
          { ctx, key: id('review'), expected: 0 },
          terms,
          { role, reviewer: role, approved: true, evidence: 'approval1' },
          signal,
        ),
      ),
    );
    await bookSignedContract(first, ctx, terms, 'signature1', signal);
  }
  await using reopened = new SqliteCommerceStore(path);
  await bookSignedContract(
    reopened,
    { ...ctx, correlation: id('redelivery') },
    terms,
    'signature1',
    signal,
  );
  const bookings = (await reopened.read(ctx, null, 10, signal)).items.filter(
    (e) => e.type === 'annual_contract.booked',
  );
  assert.equal(bookings.length, 1);
  assert.equal(bookings[0]?.payload.minor, '12000000');
  assert.equal(
    (await reopened.load(ctx, { kind: 'annual_booking', id: terms.contract }, signal))?.version,
    1,
  );
});
