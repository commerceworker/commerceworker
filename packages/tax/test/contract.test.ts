import { test } from 'node:test';
import { MemoryRateTable, testTaxProvider } from '@commerceworker/tax/testing';
import { TracedOperation } from '@commerceworker/util';
import { MemoryTraceSink } from '@commerceworker/util/testing';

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
import { currency, money } from '@commerceworker/money';
import { apportionTax, type TaxRequest } from '@commerceworker/tax';
import { id } from '@commerceworker/util';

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

import { taxLines } from '@commerceworker/tax';
import { CommerceError } from '@commerceworker/util';

const usd = currency('USD');
const additional = {
  component: 'sales',
  jurisdiction: 'local',
  taxClass: 'goods',
  inclusion: 'additional',
  bps: 1000,
  method: 'invoice',
  rounding: 'halfEven',
  lines: [{ id: 'a', taxClass: 'goods', basis: money(100n, usd) }],
  total: money(10n, usd),
} as const;

test('a bucket whose total does not match its stated rate is rejected', () => {
  assert.equal(apportionTax(additional, 'halfEven')[0]?.amount.minor, 10n);
  // Provider rounding may differ by one minor unit; more is an overcharge or undercharge.
  for (const minor of [9n, 11n])
    apportionTax({ ...additional, total: money(minor, usd) }, 'halfEven');
  for (const minor of [8n, 12n, 999999n])
    assert.throws(() => apportionTax({ ...additional, total: money(minor, usd) }, 'halfEven'), {
      code: 'invalid',
    });
  // A wrong rate or a wrong basis is caught the same way.
  assert.throws(() => apportionTax({ ...additional, bps: 2000 }, 'halfEven'), { code: 'invalid' });
  assert.throws(
    () =>
      apportionTax(
        { ...additional, lines: [{ id: 'a', taxClass: 'goods', basis: money(1000n, usd) }] },
        'halfEven',
      ),
    { code: 'invalid' },
  );
});

test('the reconciliation tolerance is a limit with a default of one minor unit', () => {
  const off = { ...additional, total: money(12n, usd) };
  assert.equal(apportionTax(off, 'halfEven', 101, { tolerance: 2 })[0]?.amount.minor, 12n);
  assert.throws(
    () =>
      apportionTax({ ...additional, total: money(11n, usd) }, 'halfEven', 101, { tolerance: 0 }),
    {
      code: 'invalid',
    },
  );
  for (const tolerance of [-1, 101, 1.5])
    assert.throws(() => apportionTax(additional, 'halfEven', 101, { tolerance }), {
      code: 'invalid',
    });
});

test('a zero rate with a positive total is rejected', () => {
  const zero = { ...additional, bps: 0, total: money(0n, usd) };
  assert.equal(apportionTax(zero, 'halfEven')[0]?.amount.minor, 0n);
  assert.throws(() => apportionTax({ ...zero, total: money(1n, usd) }, 'halfEven'), {
    code: 'invalid',
  });
  const byLine = {
    ...zero,
    method: 'line',
    total: money(1n, usd),
    amounts: [{ id: 'a', amount: money(1n, usd) }],
  } as const;
  assert.throws(() => apportionTax(byLine, 'halfEven'), { code: 'invalid' });
});

test('line amounts reconcile one line at a time', () => {
  const lines = ['a', 'b'].map((key) => ({ id: key, taxClass: 'goods', basis: money(100n, usd) }));
  const byLine = {
    ...additional,
    method: 'line',
    lines,
    total: money(20n, usd),
    amounts: [
      { id: 'a', amount: money(10n, usd) },
      { id: 'b', amount: money(10n, usd) },
    ],
  } as const;
  assert.equal(apportionTax(byLine, 'halfEven').length, 2);
  // The total matches, but one line is overcharged and the other undercharged.
  const shifted = {
    ...byLine,
    amounts: [
      { id: 'a', amount: money(15n, usd) },
      { id: 'b', amount: money(5n, usd) },
    ],
  };
  assert.throws(() => apportionTax(shifted, 'halfEven'), { code: 'invalid' });
});

test('included and additional rates apply to the pre-tax base of their class', () => {
  const included = {
    ...additional,
    inclusion: 'included',
    lines: [{ id: 'a', taxClass: 'goods', basis: money(1100n, usd) }],
    total: money(100n, usd),
  } as const;
  assert.equal(apportionTax(included, 'halfEven')[0]?.amount.minor, 100n);
  const extra = { ...included, inclusion: 'additional' } as const;
  assert.equal(apportionTax(extra, 'halfEven', 101, { includedBps: 1000 })[0]?.amount.minor, 100n);
  // Without the class's included rate, 100 is not 10% of 1100.
  assert.throws(() => apportionTax(extra, 'halfEven'), { code: 'invalid' });
  // An included bucket's class total can never be below its own rate.
  assert.throws(() => apportionTax(included, 'halfEven', 101, { includedBps: 0 }), {
    code: 'invalid',
  });
});

test('malformed buckets and requests are refused with CommerceError, not TypeError', () => {
  const malformed: unknown[] = [
    null,
    { ...additional, component: 7 },
    { ...additional, bps: 1.5 },
    { ...additional, bps: 10001 },
    { ...additional, lines: [null] },
    { ...additional, lines: [{ id: 'a', taxClass: 'goods', basis: null }] },
    { ...additional, total: null },
    { ...additional, amounts: [null] },
  ];
  for (const bucket of malformed)
    assert.throws(
      () => apportionTax(bucket as typeof additional, 'halfEven'),
      (e) => e instanceof CommerceError,
    );
  const request: TaxRequest = {
    ctx: { tenant: id('shop'), correlation: id('trace') },
    currency: usd,
    zone: 'zone',
    policy: 'policy',
    service: null,
    at: 0,
    lines: additional.lines,
  };
  for (const patch of [{ zone: '' }, { at: -1 }, { service: 3 }, { lines: [null] }, { ctx: null }])
    assert.throws(
      () => taxLines({ ...request, ...patch } as TaxRequest),
      (e) => e instanceof CommerceError && e.code === 'invalid',
    );
  assert.throws(() => taxLines(null as unknown as TaxRequest), { code: 'invalid' });
});

test('taxLines validates and returns the copy it read once', () => {
  let reads = 0;
  const line = {
    taxClass: 'goods',
    basis: money(5n, usd),
    get id() {
      return ++reads === 1 ? 'a' : 'bad id';
    },
  };
  const [copy] = taxLines({
    ctx: { tenant: id('shop'), correlation: id('trace') },
    currency: usd,
    zone: 'zone',
    policy: 'policy',
    service: null,
    at: 0,
    lines: [line],
  });
  assert.equal(copy?.id, 'a');
  assert.equal(reads, 1);
});

test('the rate table stores the rate fields it validated', async () => {
  let reads = 0;
  const table = new MemoryRateTable([
    {
      tenant: id('shop'),
      zone: 'zone',
      policy: 'policy',
      revision: 'r',
      expiresAt: 10,
      rates: [
        {
          taxClass: 'goods',
          component: 'sales',
          jurisdiction: 'local',
          inclusion: 'additional',
          method: 'invoice',
          rounding: 'halfEven',
          get bps() {
            return ++reads === 1 ? 1000 : 99999;
          },
        },
      ],
    },
  ]);
  const signal = new AbortController().signal;
  try {
    const quote = await table.quote(
      {
        ctx: { tenant: id('shop'), correlation: id('trace') },
        currency: usd,
        zone: 'zone',
        policy: 'policy',
        service: null,
        at: 0,
        lines: additional.lines,
      },
      signal,
    );
    assert.equal(quote.buckets[0]?.bps, 1000);
    assert.equal(quote.buckets[0]?.total.minor, 10n);
    assert.equal(reads, 1);
  } finally {
    await table.close(signal);
  }
});
