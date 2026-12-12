import assert from 'node:assert/strict';
import { test } from 'node:test';
import { currency, money } from '@commerceworker/money';
import { applyPromotions, type PromotionRule } from '@commerceworker/promotion';
import { CommerceError } from '@commerceworker/util';

const c = currency('USD');
test('eligibility, rule order, exclusivity and remaining-basis caps', () => {
  const lines = ['a', 'b'].map((id, i) => ({ id, variantId: id, gross: money(BigInt(i + 1), c) }));
  const base = {
    priority: 1,
    startsAt: 0,
    endsAt: 5,
    group: 'g',
    kind: 'fixed',
    amount: money(9n, c),
  } as const;
  const rules: PromotionRule[] = [
    { ...base, id: 'z' },
    { ...base, id: 'a', variantId: 'a' },
    {
      ...base,
      id: 'p',
      priority: 2,
      group: 'other',
      kind: 'percentage',
      bps: 5000,
      rounding: 'halfEven',
    },
    { ...base, id: 'none', variantId: 'missing' },
  ];
  const result = applyPromotions(lines, rules, 4);
  assert.deepEqual(
    result.applied.map((v) => v.ruleId),
    ['a', 'p'],
  );
  assert.deepEqual(
    result.lines.map((v) => v.discount.minor),
    [1n, 1n],
  );
  assert.equal(applyPromotions(lines, rules, 5).applied.length, 0);
});
test('seeded promotion arithmetic conserves line discounts and never spends past basis', () => {
  let seed = 321;
  const draw = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };
  for (let n = 0; n < 300; n++) {
    const lines = Array.from({ length: 1 + (draw() % 9) }, (_, i) => ({
      id: String(i),
      variantId: 'v',
      gross: money(BigInt(draw() % 100), c),
    }));
    const rate = draw() % 10001,
      fixed = draw() % 100;
    const base = { priority: 1, startsAt: 0, endsAt: 1 };
    const rules: PromotionRule[] = [
      { ...base, id: 'a', kind: 'fixed', amount: money(BigInt(fixed), c) },
      { ...base, id: 'b', kind: 'percentage', bps: rate, rounding: 'floor' },
    ];
    const { lines: out, applied } = applyPromotions(lines, rules, 0);
    const sum = lines.reduce((v, l) => v + Number(l.gross.minor), 0);
    const capped = Math.min(sum, fixed);
    assert.equal(
      out.reduce((v, l) => v + l.discount.minor, 0n),
      BigInt(capped + Math.floor(((sum - capped) * rate) / 10000)),
    );
    for (const [i, l] of out.entries()) {
      assert.ok(l.discount.minor <= lines[i]!.gross.minor);
      assert.equal(
        l.discount.minor,
        applied.filter((a) => a.lineId === l.id).reduce((v, a) => v + a.amount.minor, 0n),
      );
    }
  }
});

test('line discounts reconcile to applied amounts when a catalog price changes between reads', () => {
  let reads = 0;
  const line = {
    id: 'line',
    variantId: 'book',
    get gross() {
      return money(++reads <= 2 ? 100n : 200n, c);
    },
  };
  const rule = {
    id: 'sale',
    priority: 0,
    startsAt: 0,
    endsAt: 1,
    kind: 'fixed',
    amount: money(10n, c),
  } as const;
  const result = applyPromotions([line], [rule], 0);
  assert.deepEqual(result.lines[0]?.discount, result.applied[0]?.amount);
  assert.equal(reads, 1);
});

test('fixed promotions apply the amount validated in the basket currency', () => {
  let reads = 0;
  const rule = {
    id: 'sale',
    priority: 0,
    startsAt: 0,
    endsAt: 1,
    kind: 'fixed',
    get amount() {
      return ++reads === 1 ? money(10n, c) : money(90n, currency('EUR'));
    },
  } as const;
  const result = applyPromotions(
    [{ id: 'line', variantId: 'book', gross: money(100n, c) }],
    [rule],
    0,
  );
  assert.deepEqual(result.applied[0]?.amount, money(10n, c));
  assert.equal(reads, 1);
});

test('malformed baskets and rules are refused with stable codes', () => {
  const line = { id: 'l0', variantId: 'v', gross: money(100n, c) };
  const rule: PromotionRule = {
    id: 'r',
    priority: 0,
    startsAt: 10,
    endsAt: 20,
    kind: 'percentage',
    bps: 1000,
    rounding: 'floor',
  };
  const fixed: PromotionRule = { ...rule, kind: 'fixed', amount: money(5n, c) } as PromotionRule;
  const many = <T>(n: number, make: (i: number) => T) =>
    Array.from({ length: n }, (_, i) => make(i));
  const table: readonly [string, () => unknown, string][] = [
    [
      '33 rules',
      () =>
        applyPromotions(
          [line],
          many(33, (i) => ({ ...rule, id: `r${i}` })),
          10,
        ),
      'capacity',
    ],
    [
      '101 lines',
      () =>
        applyPromotions(
          many(101, (i) => ({ ...line, id: `l${i}` })),
          [],
          10,
        ),
      'capacity',
    ],
    ['duplicate rule id', () => applyPromotions([line], [rule, rule], 10), 'invalid'],
    ['duplicate line id', () => applyPromotions([line, line], [], 10), 'invalid'],
    [
      'mixed line currency',
      () =>
        applyPromotions([line, { ...line, id: 'l1', gross: money(1n, currency('EUR')) }], [], 10),
      'currency',
    ],
    [
      'rule in another currency',
      () =>
        applyPromotions(
          [line],
          [{ ...fixed, amount: money(5n, currency('EUR')) } as PromotionRule],
          10,
        ),
      'currency',
    ],
    [
      'negative gross',
      () => applyPromotions([{ ...line, gross: money(-1n, c) }], [], 10),
      'invalid',
    ],
    [
      'negative fixed amount',
      () => applyPromotions([line], [{ ...fixed, amount: money(-1n, c) } as PromotionRule], 10),
      'invalid',
    ],
    ['bps above 10000', () => applyPromotions([line], [{ ...rule, bps: 10001 }], 10), 'invalid'],
    ['negative bps', () => applyPromotions([line], [{ ...rule, bps: -1 }], 10), 'invalid'],
    [
      'unknown rounding',
      () => applyPromotions([line], [{ ...rule, rounding: 'up' as never }], 10),
      'invalid',
    ],
    [
      'endsAt equal to startsAt',
      () => applyPromotions([line], [{ ...rule, endsAt: 10 }], 10),
      'invalid',
    ],
    [
      'endsAt before startsAt',
      () => applyPromotions([line], [{ ...rule, endsAt: 5 }], 10),
      'invalid',
    ],
    [
      'negative startsAt',
      () => applyPromotions([line], [{ ...rule, startsAt: -1 }], 10),
      'invalid',
    ],
    [
      'fractional priority',
      () => applyPromotions([line], [{ ...rule, priority: 0.5 }], 10),
      'invalid',
    ],
    [
      'unknown kind',
      () => applyPromotions([line], [{ ...rule, kind: 'bogo' } as never], 10),
      'invalid',
    ],
    ['malformed rule id', () => applyPromotions([line], [{ ...rule, id: 'a b' }], 10), 'invalid'],
    ['malformed group', () => applyPromotions([line], [{ ...rule, group: '' }], 10), 'invalid'],
    ['null rule', () => applyPromotions([line], [null as never], 10), 'invalid'],
    ['null line', () => applyPromotions([null as never], [], 10), 'invalid'],
    [
      'line without gross',
      () => applyPromotions([{ ...line, gross: null as never }], [], 10),
      'invalid',
    ],
    ['malformed line id', () => applyPromotions([{ ...line, id: '' }], [], 10), 'invalid'],
    ['negative time', () => applyPromotions([line], [], -1), 'invalid'],
    ['fractional time', () => applyPromotions([line], [], 1.5), 'invalid'],
    ['rules not a list', () => applyPromotions([line], null as never, 10), 'invalid'],
  ];
  for (const [name, call, code] of table)
    assert.throws(
      call,
      (e: unknown) => e instanceof CommerceError && e.code === code,
      `${name} should refuse with ${code}`,
    );
  // Limit boundaries: exactly 32 rules and 100 lines are accepted.
  applyPromotions(
    [line],
    many(32, (i) => ({ ...rule, id: `r${i}` })),
    10,
  );
  applyPromotions(
    many(100, (i) => ({ ...line, id: `l${i}` })),
    [],
    10,
  );
});

test('validity is inclusive at startsAt and exclusive at endsAt', () => {
  const line = { id: 'l', variantId: 'v', gross: money(100n, c) };
  const rule = {
    id: 'r',
    priority: 0,
    startsAt: 10,
    endsAt: 20,
    kind: 'fixed',
    amount: money(5n, c),
  } as const;
  assert.equal(applyPromotions([line], [rule], 9).applied.length, 0);
  assert.equal(applyPromotions([line], [rule], 10).applied.length, 1);
  assert.equal(applyPromotions([line], [rule], 19).applied.length, 1);
  assert.equal(applyPromotions([line], [rule], 20).applied.length, 0);
  assert.equal(applyPromotions([line], [{ ...rule, endsAt: 11 }], 10).applied.length, 1);
});

test('an empty basket returns an empty allocation', () => {
  const rule = {
    id: 'r',
    priority: 0,
    startsAt: 0,
    endsAt: 1,
    kind: 'fixed',
    amount: money(5n, c),
  } as const;
  assert.deepEqual(applyPromotions([], [], 0), { lines: [], applied: [] });
  assert.deepEqual(applyPromotions([], [rule], 0), { lines: [], applied: [] });
  assert.throws(
    () =>
      applyPromotions(
        [],
        Array.from({ length: 33 }, (_, i) => ({ ...rule, id: `r${i}` })),
        0,
      ),
    { code: 'capacity' },
  );
});
