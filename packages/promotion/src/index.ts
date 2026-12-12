import {
  allocate,
  type Currency,
  currency as currencyOf,
  type Money,
  money,
  nonnegative,
  type Rounding,
  roundRatio,
} from '@commerceworker/money';
import {
  boundedList,
  identifier,
  integer,
  natural,
  requireValid,
  uniqueIndex,
} from '@commerceworker/util';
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
function object(value: unknown): void {
  requireValid(value !== null && typeof value === 'object' && !Array.isArray(value));
}
/** Reads each rule field once and validates the copy. Malformed rules are `invalid`. */
function validatedRule(rule: PromotionRule, code: Currency): PromotionRule {
  object(rule);
  const { id, priority, group, variantId, kind, startsAt: from, endsAt: until } = rule;
  const startsAt = natural(from);
  const base = {
    id: identifier(id),
    priority: natural(priority),
    startsAt,
    endsAt: natural(until, startsAt + 1),
    ...(group === undefined ? {} : { group: identifier(group) }),
    ...(variantId === undefined ? {} : { variantId: identifier(variantId) }),
  };
  if (kind === 'fixed') return { ...base, kind, amount: nonnegative(rule.amount, code) };
  requireValid(kind === 'percentage');
  const { bps, rounding } = rule;
  roundRatio(0n, 1n, rounding);
  return { ...base, kind, bps: natural(bps, 0, 10000), rounding };
}

/**
 * Applies rules active at `at` (startsAt <= at < endsAt) to the basket. An empty basket returns
 * `{ lines: [], applied: [] }` after checking only the rule count. Malformed lines or rules throw
 * `CommerceError('invalid')`, more than the line or rule limit throws `CapacityError`, and an
 * amount in another currency throws `CurrencyMismatchError` (`currency`).
 */
export function applyPromotions(
  lines: readonly EligibleLine[],
  rules: readonly PromotionRule[],
  at: number,
  limits?: { readonly lines?: number; readonly rules?: number },
): DiscountAllocation {
  natural(at);
  const maxLines = integer(limits?.lines ?? 100),
    maxRules = integer(limits?.rules ?? 32);
  const basket = boundedList(lines, maxLines).map((line) => {
    object(line);
    const { id, variantId, gross } = line;
    object(gross);
    const { minor, currency } = gross;
    return {
      id: identifier(id),
      variantId: identifier(variantId),
      gross: { minor, currency },
    };
  });
  uniqueIndex(basket, (line) => line.id, maxLines);
  const first = basket[0];
  if (!first) {
    boundedList(rules, maxRules);
    return { lines: [], applied: [] };
  }
  const code = currencyOf(first.gross.currency);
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
