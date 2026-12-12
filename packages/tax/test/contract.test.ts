import { test } from 'node:test';
import { MemoryRateTable, testTaxProvider } from '@commerce-primitives/tax/testing';
import { TracedOperation } from '@commerce-primitives/util';
import { MemoryTraceSink } from '@commerce-primitives/util/testing';

test('memory and traced implementations pass the same contract', async () => {
  for (const wrapped of [false, true])
    await testTaxProvider((rows) => {
      const memory = new MemoryRateTable(rows);
      if (!wrapped) return memory;
      type Args = Parameters<typeof memory.quote>;
      const trace = new TracedOperation(
        { run: (args: Args, signal: AbortSignal) => memory.quote(args[0], signal) },
        new MemoryTraceSink(),
      );
      return { quote: (...args: Args) => trace.run(args, args[1]) };
    }, new AbortController().signal);
});

import assert from 'node:assert/strict';
import { currency, money } from '@commerce-primitives/money';
import { apportionTax, type TaxRequest } from '@commerce-primitives/tax';
import { id } from '@commerce-primitives/util';

test('rounding each half-cent line and rounding the invoice produce distinct totals', async () => {
  const code = currency('USD');
  const input: TaxRequest = {
    ctx: { tenant: id('shop'), correlation: id('trace') },
    currency: code,
    policy: 'policy',
    zone: 'zone',
    service: null,
    at: 0,
    lines: ['b', 'a'].map((key) => ({ id: key, taxClass: 'goods', basis: money(5n, code) })),
  };
  const rate = {
    taxClass: 'goods',
    component: 'local',
    jurisdiction: 'local',
    bps: 1000,
    inclusion: 'additional',
    rounding: 'halfEven',
  } as const;
  for (const method of ['line', 'invoice'] as const) {
    const table = new MemoryRateTable([
      {
        tenant: input.ctx.tenant,
        policy: input.policy,
        zone: input.zone,
        revision: 'r',
        expiresAt: 99,
        rates: [{ ...rate, method }],
      },
    ]);
    const [bucket] = (await table.quote(input, new AbortController().signal)).buckets;
    assert.ok(bucket);
    assert.equal(bucket.total.minor, method === 'line' ? 0n : 1n);
    assert.deepEqual(
      apportionTax(bucket, 'halfEven').map((l) => l.amount.minor),
      method === 'line' ? [0n, 0n] : [0n, 1n],
    );
    await table.close();
  }
});

test('included tax cannot exceed the amount it was included in', () => {
  const code = currency('USD');
  const bucket = {
    component: 'vat',
    jurisdiction: 'local',
    taxClass: 'goods',
    inclusion: 'included',
    bps: 1000,
    method: 'invoice',
    rounding: 'ceil',
    lines: ['a', 'b'].map((id) => ({ id, taxClass: 'goods', basis: money(1n, code) })),
    total: money(3n, code),
  } as const;
  assert.throws(() => apportionTax(bucket, 'ceil'), { code: 'invalid' });
  const byLine = {
    ...bucket,
    method: 'line',
    total: money(2n, code),
    amounts: [
      { id: 'a', amount: money(2n, code) },
      { id: 'b', amount: money(0n, code) },
    ],
  } as const;
  assert.throws(() => apportionTax(byLine, 'ceil'), { code: 'invalid' });
  assert.deepEqual(apportionTax({ ...byLine, inclusion: 'additional' }, 'ceil'), byLine.amounts);
});

test('independently rounded included components must fit each line together', async () => {
  const code = currency('USD');
  const tenant = id<'tenant'>('shop');
  const rate = {
    jurisdiction: 'local',
    taxClass: 'goods',
    inclusion: 'included',
    bps: 1000,
    method: 'invoice',
    rounding: 'ceil',
  } as const;
  const table = new MemoryRateTable([
    {
      tenant,
      zone: 'west',
      policy: 'policy',
      revision: 'v1',
      expiresAt: 20,
      rates: ['city', 'county'].map((component) => ({ ...rate, component })),
    },
  ]);
  const signal = new AbortController().signal;
  const request = {
    ctx: { tenant, correlation: id<'correlation'>('test') },
    currency: code,
    zone: 'west',
    service: null,
    policy: 'policy',
    at: 0,
  };
  try {
    const lines = ['a', 'b'].map((id) => ({ id, taxClass: 'goods', basis: money(1n, code) }));
    await assert.rejects(table.quote({ ...request, lines }, signal), { code: 'invalid' });
    const valid = await table.quote(
      { ...request, lines: [{ ...lines[0]!, basis: money(2n, code) }] },
      signal,
    );
    assert.deepEqual(
      valid.buckets.map((b) => b.total.minor),
      [1n, 1n],
    );
  } finally {
    await table.close(signal);
  }
});
