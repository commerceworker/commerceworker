import assert from 'node:assert/strict';
import { test } from 'node:test';
import { currency, money } from '@commerce-primitives/money';
import { applyPromotions, type PromotionRule } from '@commerce-primitives/promotion';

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
