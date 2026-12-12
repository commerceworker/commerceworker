import {
  allocate,
  type Currency,
  type Money,
  money,
  nonnegative,
  type Rounding,
  roundRatio,
} from '@commerce-primitives/money';
import { boundedList, id, integer, requireValid, uniqueIndex } from '@commerce-primitives/util';
export interface EligibleLine {
  readonly id: string;
  readonly variantId: string;
  readonly gross: Money;
}
interface RuleBase {
  readonly id: string;
  readonly priority: number;
  readonly group?: string;
  readonly variantId?: string;
  readonly startsAt: number;
  readonly endsAt: number;
}
export type PromotionRule = RuleBase &
  (
    | { readonly kind: 'fixed'; readonly amount: Money }
    | { readonly kind: 'percentage'; readonly bps: number; readonly rounding: Rounding }
  );
export interface DiscountAllocation {
  readonly lines: readonly { readonly id: string; readonly discount: Money }[];
  readonly applied: readonly {
    readonly ruleId: string;
    readonly lineId: string;
    readonly amount: Money;
  }[];
}
function validatedRule(rule: PromotionRule, code: Currency): PromotionRule {
  const { group, variantId, kind } = rule;
  const startsAt = integer(rule.startsAt, 0);
  const base = {
    id: id(rule.id),
    priority: integer(rule.priority, 0),
    startsAt,
    endsAt: integer(rule.endsAt, startsAt + 1),
    ...(group === undefined ? {} : { group: id(group) }),
    ...(variantId === undefined ? {} : { variantId: id(variantId) }),
  };
  if (kind === 'fixed') return { ...base, kind, amount: nonnegative(rule.amount, code) };
  requireValid(kind === 'percentage');
  const rounding = rule.rounding;
  roundRatio(0n, 1n, rounding);
  return { ...base, kind, bps: integer(rule.bps, 0, 10000), rounding };
}

export function applyPromotions(
  lines: readonly EligibleLine[],
  rules: readonly PromotionRule[],
  at: number,
  limits?: { readonly lines?: number; readonly rules?: number },
): DiscountAllocation {
  integer(at, 0);
  const maxLines = integer(limits?.lines ?? 100),
    maxRules = integer(limits?.rules ?? 32);
  const basket = boundedList(lines, maxLines).map((line) => {
    const { minor, currency } = line.gross;
    return { id: id(line.id), variantId: id(line.variantId), gross: { minor, currency } };
  });
  uniqueIndex(basket, (line) => line.id, maxLines);
  const code = basket[0]?.gross.currency;
  requireValid(code);
  const remaining = basket.map((line) => nonnegative(line.gross, code).minor);
  const sorted = boundedList(rules, maxRules).map((rule) => validatedRule(rule, code));
  uniqueIndex(sorted, (rule) => rule.id, maxRules);
  const used = new Set<string>();
  const applied: { ruleId: string; lineId: string; amount: Money }[] = [];
  sorted.sort((a, b) => a.priority - b.priority || (a.id < b.id ? -1 : 1));
  for (const r of sorted) {
    if (at < r.startsAt || at >= r.endsAt || (r.group && used.has(r.group))) continue;
    const eligible: { id: string; weight: bigint; index: number }[] = [];
    let basis = 0n;
    for (const [index, l] of basket.entries())
      if ((!r.variantId || r.variantId === l.variantId) && remaining[index]! > 0n) {
        eligible.push({ id: l.id, weight: remaining[index]!, index });
        basis += remaining[index]!;
      }
    const desired =
      r.kind === 'fixed' ? r.amount.minor : roundRatio(basis * BigInt(r.bps), 10000n, r.rounding);
    const discount = desired < basis ? desired : basis;
    if (!discount) continue;
    const parts = allocate(money(discount, code), eligible, { maxShares: maxLines });
    for (const [i, part] of parts.entries()) {
      const index = eligible[i]!.index;
      remaining[index] = remaining[index]! - part.amount.minor;
      if (part.amount.minor) applied.push({ ruleId: r.id, lineId: part.id, amount: part.amount });
    }
    if (r.group) used.add(r.group);
  }
  return {
    lines: basket.map((l, i) => ({
      id: l.id,
      discount: money(l.gross.minor - remaining[i]!, code),
    })),
    applied,
  };
}
