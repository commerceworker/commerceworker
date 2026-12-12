import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  add,
  allocate,
  currency,
  currencyRevision,
  decodeMoney,
  encodeMoney,
  minorDigits,
  money,
  nonnegative,
  parseMoney,
  roundRatio,
  saleCurrency,
} from '@commerceworker/money';
import { CommerceError } from '@commerceworker/util';

const usd = currency('USD');
test('wire amounts, decimal precision, ISO codes and explicit bounds', () => {
  for (const [code, decimal, minor] of [
    ['USD', '-0.03', -3n],
    ['JPY', '5', 5n],
    ['KWD', '1.234', 1234n],
    ['BHD', '-0.001', -1n],
  ] as const) {
    const m = parseMoney(decimal, currency(code));
    assert.equal(m.minor, minor);
    assert.deepEqual(decodeMoney(encodeMoney(m)), m);
  }
  assert.equal(minorDigits(usd), 2);
  assert.equal(minorDigits(currency('CLF'), '2026-09-17'), 4);
  assert.throws(() => minorDigits(usd, 'unpublished'), { code: 'currency' });
  assert.throws(() => minorDigits(usd, '__proto__'), { code: 'currency' });
  assert.equal(add(money(1n, usd), money(2n, usd)).minor, 3n);
  for (const code of ['usd', 'XXX', 'toString', 'ABC']) assert.throws(() => currency(code));
  for (const s of ['1.000', '1e3', 'NaN', '01', '1.', '1'.repeat(30)])
    assert.throws(() => parseMoney(s, usd));
  for (const s of ['-0', '03', '0.5', '1'.repeat(27)])
    assert.throws(() => decodeMoney({ currency: 'USD', minor: s }));
  assert.throws(() => money(10n ** 24n, usd));
  assert.throws(() => add(money(0n, usd), money(0n, currency('GBP'))));
});
test('round rational amounts against exhaustive small nearest-integer oracle', () => {
  for (let n = -50; n <= 50; n++)
    for (let d = 1; d <= 13; d++) {
      const x = n / d;
      const floor = Math.floor(x),
        ceil = Math.ceil(x);
      const near = x - floor < ceil - x ? floor : ceil;
      const tie = x - floor === ceil - x;
      const expected = {
        floor,
        ceil,
        towardZero: Math.trunc(x),
        halfEven: tie ? (floor % 2 === 0 ? floor : ceil) : near,
        halfAwayFromZero: tie ? (n < 0 ? floor : ceil) : near,
      };
      for (const mode of Object.keys(expected) as (keyof typeof expected)[])
        assert.equal(roundRatio(BigInt(n), BigInt(d), mode), BigInt(expected[mode]));
    }
  assert.throws(() => roundRatio(1n, 0n, 'floor'));
  assert.throws(() => roundRatio(1n, 2n, 'bad' as 'floor'));
});
test('seeded allocations conserve money and use stable largest remainders', () => {
  let state = 4369;
  const draw = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
  for (let iteration = 0; iteration < 500; iteration++) {
    const shares = Array.from({ length: 1 + (draw() % 8) }, (_, i) => ({
      id: String(i),
      weight: BigInt(1 + (draw() % 12)),
    }));
    const total = BigInt(draw() % 201) - 100n;
    const rows = allocate(money(total, usd), shares);
    const reversed = allocate(money(total, usd), [...shares].reverse())
      .slice()
      .reverse();
    assert.deepEqual(rows, reversed);
    assert.equal(
      rows.reduce((s, v) => s + v.amount.minor, 0n),
      total,
    );
    const weights = shares.reduce((s, v) => s + Number(v.weight), 0);
    const exact = shares.map(
      (s) => (Number(total < 0 ? -total : total) * Number(s.weight)) / weights,
    );
    const floors = exact.map(Math.floor);
    const ranked = exact
      .map((_, i) => ({
        i,
        r: (Number(total < 0 ? -total : total) * Number(shares[i]!.weight)) % weights,
      }))
      .sort((a, b) => b.r - a.r || a.i - b.i);
    for (const { i } of ranked.slice(
      0,
      Math.abs(Number(total)) - floors.reduce((a, b) => a + b, 0),
    ))
      floors[i]!++;
    assert.deepEqual(
      rows.map((v) => v.amount.minor),
      floors.map((n) => BigInt(n) * (total < 0n ? -1n : 1n)),
      `seed=4369 iteration=${iteration}`,
    );
  }
  assert.equal(allocate(money(0n, usd), [{ id: 'a', weight: 0n }])[0]?.amount.minor, 0n);
  for (const shares of [
    [],
    [{ id: 'a', weight: 0n }],
    [{ id: 'a', weight: -1n }],
    [
      { id: 'a', weight: 1n },
      { id: 'a', weight: 1n },
    ],
  ])
    assert.throws(() => allocate(money(1n, usd), shares));
  assert.throws(() =>
    allocate(
      money(1n, usd),
      [
        { id: 'a', weight: 1n },
        { id: 'b', weight: 1n },
      ],
      { maxShares: 1 },
    ),
  );
});

test('allocation uses the same share identities and weights for validation and payout', () => {
  let idsRead = 0;
  let weightsRead = 0;
  const rows = allocate(money(100n, usd), [
    {
      get id() {
        return ++idsRead === 1 ? 'a' : 'b';
      },
      get weight() {
        return ++weightsRead < 3 ? 1n : 10n;
      },
    },
    { id: 'b', weight: 1n },
  ]);
  assert.deepEqual(rows, [
    { id: 'a', amount: money(50n, usd) },
    { id: 'b', amount: money(50n, usd) },
  ]);
  assert.equal(idsRead, 1);
  assert.equal(weightsRead, 1);
});

test('addition and wire decoding use the currency and minor units they checked', () => {
  let currenciesRead = 0;
  assert.deepEqual(
    add(
      {
        get currency() {
          return ++currenciesRead === 1 ? usd : currency('GBP');
        },
        minor: 2n,
      },
      money(3n, usd),
    ),
    money(5n, usd),
  );
  assert.equal(currenciesRead, 1);
  let amountsRead = 0;
  assert.throws(
    () =>
      decodeMoney({
        currency: 'USD',
        get minor() {
          return ++amountsRead === 1 ? '10' : '0x20';
        },
      }),
    { code: 'invalid' },
  );
  assert.equal(amountsRead, 0);
});

const invalid = { code: 'invalid' };
const capacity = { code: 'capacity' };

test('saleCurrency admits only sales codes; currency still reads stored fund codes', () => {
  assert.equal(currencyRevision, '2026-09-17');
  const admitted = [];
  for (let a = 65; a <= 90; a++)
    for (let b = 65; b <= 90; b++)
      for (let c = 65; c <= 90; c++) {
        const code = String.fromCharCode(a, b, c);
        try {
          saleCurrency(code);
          admitted.push(code);
        } catch (error) {
          assert.ok(error instanceof CommerceError && error.code === 'currency');
        }
      }
  assert.equal(admitted.length, 155);
  const funds = ['BOV', 'CHE', 'CHW', 'CLF', 'COU', 'MXV', 'USN', 'UYI', 'UYW', 'XAD'];
  for (const code of funds) {
    assert.throws(() => saleCurrency(code), { code: 'currency' });
    assert.equal(currency(code), code);
  }
  assert.equal(minorDigits(currency('CLF')), 4);
  assert.equal(minorDigits(currency('UYI')), 0);
  for (const code of ['USD', 'CHF', 'CLP', 'MXN', 'UYU', 'BOB', 'COP'])
    assert.equal(saleCurrency(code), code);
  assert.throws(() => currency('ZZZ'), { code: 'currency' });
});

test('decimal input rejects signs, whitespace, bare fractions and non-ASCII digits', () => {
  for (const s of ['+1', ' 1', '1 ', '1\n', '\t1', '.5', '-.5', '-', '', '１', '١', '1.٥', '1_000'])
    assert.throws(() => parseMoney(s, usd), invalid, JSON.stringify(s));
  for (const s of ['-0', '-0.00', '0.0', '-0.0'])
    assert.deepEqual(encodeMoney(parseMoney(s, usd)), { currency: 'USD', minor: '0' });
  assert.equal(parseMoney('-0', usd).minor, 0n);
  assert.equal(parseMoney('-0.00', usd).minor, 0n);
});

test('wire decoding accepts exactly currency and minor', () => {
  assert.deepEqual(decodeMoney({ currency: 'USD', minor: '7' }), money(7n, usd));
  for (const wire of [
    { currency: 'USD', minor: '7', extra: true },
    { currency: 'USD' },
    { minor: '7' },
    Object.assign(Object.create({ inherited: 1 }), { currency: 'USD', minor: '7' }),
    { currency: 'USD', minor: '7', [Symbol('x')]: 1 },
    null,
    '7',
    [],
  ])
    assert.throws(() => decodeMoney(wire as never), invalid);
  // An amount stored in a fund code before it was excluded still decodes.
  assert.deepEqual(decodeMoney({ currency: 'CLF', minor: '1' }), money(1n, currency('CLF')));
  assert.throws(() => decodeMoney({ currency: 'ZZZ', minor: '1' }), { code: 'currency' });
  assert.throws(() => decodeMoney({ currency: 'USD', minor: 7 } as never), invalid);
});

test('untrusted values refuse with CommerceError, never TypeError or RangeError', () => {
  const calls: (() => unknown)[] = [
    () => money(1 as never, usd),
    () => money(1n, usd, { digits: 0 }),
    () => money(1n, usd, { digits: 1.5 }),
    () => money(1n, usd, { digits: '2' as never }),
    () => money(1n, usd, { unknown: 1 } as never),
    () => money(1n, usd, null as never),
    () => parseMoney('1', usd, { digits: -1 }),
    () => parseMoney(1 as never, usd),
    () => encodeMoney(null as never),
    () => encodeMoney({ currency: usd, minor: '1' } as never),
    () => decodeMoney(undefined as never),
    () => add(null as never, money(1n, usd)),
    () => add(money(1n, usd), undefined as never),
    () => roundRatio(1 as never, 2n, 'floor'),
    () => roundRatio(1n, 2n, 'floor', { rateDigits: 0 }),
    () => allocate(null as never, [{ id: 'a', weight: 1n }]),
    () => allocate(money(1n, usd), null as never),
    () => allocate(money(1n, usd), [null] as never),
    () => allocate(money(1n, usd), [{ id: 1, weight: 1n }] as never),
    () => allocate(money(1n, usd), [{ id: 'a', weight: 1 }] as never),
    () => allocate(money(1n, usd), [{ id: 'a', weight: 1n }], { maxShares: -1 }),
    () => nonnegative(null as never, usd),
    () => minorDigits(null as never),
  ];
  for (const [i, call] of calls.entries())
    assert.throws(call, (error) => error instanceof CommerceError, `call ${i}`);
});

test('roundRatio accepts operands up to their bounds and refuses one past them', () => {
  const n = 10n ** 42n - 1n,
    d = 10n ** 18n - 1n;
  assert.equal(roundRatio(n, 1n, 'floor'), n);
  assert.equal(roundRatio(-n, 1n, 'ceil'), -n);
  assert.equal(roundRatio(n, d, 'towardZero'), n / d);
  assert.equal(roundRatio(-n, d, 'floor'), -n / d - 1n);
  assert.throws(() => roundRatio(n + 1n, 1n, 'floor'), capacity);
  assert.throws(() => roundRatio(-n - 1n, 1n, 'floor'), capacity);
  assert.throws(() => roundRatio(1n, d + 1n, 'floor'), capacity);
  assert.throws(() => roundRatio(1n, -1n, 'floor'), invalid);
  assert.equal(roundRatio(10n ** 4n - 1n, 1n, 'floor', { digits: 2, rateDigits: 2 }), 9999n);
  assert.throws(() => roundRatio(10n ** 4n, 1n, 'floor', { digits: 2, rateDigits: 2 }), capacity);
  assert.throws(() => roundRatio(1n, 100n, 'floor', { digits: 2, rateDigits: 2 }), capacity);
});

test('allocation gives zero-weight lines nothing when mixed with positive weights', () => {
  const rows = allocate(money(-7n, usd), [
    { id: 'z1', weight: 0n },
    { id: 'a', weight: 1n },
    { id: 'z2', weight: 0n },
    { id: 'b', weight: 2n },
  ]);
  assert.deepEqual(
    rows.map((r) => [r.id, r.amount.minor]),
    [
      ['z1', 0n],
      ['a', -2n],
      ['z2', 0n],
      ['b', -5n],
    ],
  );
  const ties = allocate(money(1n, usd), [
    { id: 'a', weight: 0n },
    { id: 'b', weight: 1n },
    { id: 'c', weight: 1n },
  ]);
  assert.deepEqual(
    ties.map((r) => r.amount.minor),
    [0n, 1n, 0n],
  );
  assert.equal(
    allocate(
      money(1n, usd),
      [
        { id: 'a', weight: 1n },
        { id: 'b', weight: 1n },
      ],
      { maxShares: 2 },
    ).length,
    2,
  );
});

test('nonnegative admits zero and positive amounts in the expected currency', () => {
  assert.deepEqual(nonnegative(money(0n, usd), usd), money(0n, usd));
  assert.deepEqual(nonnegative(money(5n, usd), usd), money(5n, usd));
  assert.throws(() => nonnegative(money(-1n, usd), usd), invalid);
  assert.throws(() => nonnegative(money(1n, usd), currency('EUR')), { code: 'currency' });
  assert.throws(() => nonnegative({ currency: usd, minor: 10n ** 24n }, usd), capacity);
});
