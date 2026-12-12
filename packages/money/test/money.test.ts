import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  add,
  allocate,
  currency,
  decodeMoney,
  encodeMoney,
  minorDigits,
  money,
  parseMoney,
  roundRatio,
} from '@commerce-primitives/money';

const usd = currency('USD');
test('wire amounts, decimal precision, ISO codes and explicit bounds', () => {
  for (const [code, decimal, minor] of [
    ['USD', '-0.03', -3n],
    ['JPY', '5', 5n],
    ['KWD', '1.234', 1234n],
    ['CLF', '0.0001', 1n],
  ] as const) {
    const m = parseMoney(decimal, currency(code));
    assert.equal(m.minor, minor);
    assert.deepEqual(decodeMoney(encodeMoney(m)), m);
  }
  assert.equal(minorDigits(usd), 2);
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
  assert.deepEqual(
    decodeMoney({
      currency: 'USD',
      get minor() {
        return ++amountsRead === 1 ? '10' : '0x20';
      },
    }),
    money(10n, usd),
  );
  assert.equal(amountsRead, 1);
});
