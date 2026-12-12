import { type Currency, nonnegative, roundRatio } from '@commerce-primitives/money';
import type { PromotionRule } from '@commerce-primitives/promotion';
import { boundedList, context, fields, id, integer, requireValid } from '@commerce-primitives/util';
import { type QuoteRequest, validatePriceRequest } from './index.ts';

function copyRule(r: PromotionRule, code: Currency): PromotionRule {
  const allowed = ['kind', 'id', 'priority', 'startsAt', 'endsAt', 'group', 'variantId'];
  fields(r, r.kind === 'fixed' ? [...allowed, 'amount'] : [...allowed, 'bps', 'rounding']);
  const { group, variantId } = r;
  const startsAt = integer(r.startsAt, 0);
  const common = {
    id: id(r.id),
    priority: integer(r.priority, 0),
    startsAt,
    endsAt: integer(r.endsAt, startsAt + 1),
    ...(group !== undefined ? { group: id(group) } : {}),
    ...(variantId !== undefined ? { variantId: id(variantId) } : {}),
  };
  if (r.kind === 'fixed') {
    const amount = r.amount;
    fields(amount, ['minor', 'currency']);
    return { ...common, kind: r.kind, amount: nonnegative(amount, code) };
  }
  requireValid(r.kind === 'percentage');
  const rounding = r.rounding;
  roundRatio(0n, 1n, rounding);
  return { ...common, kind: r.kind, bps: integer(r.bps, 0, 10000), rounding };
}

export function normalizeRequest(
  input: QuoteRequest,
  maxLines: number,
  maxRules: number,
  maxQuantity: number,
): QuoteRequest {
  fields(input, [
    'ctx',
    'currency',
    'priceList',
    'lines',
    'cartId',
    'cartVersion',
    'rulesRevision',
    'rules',
    'zone',
    'service',
    'taxPolicy',
  ]);
  fields(input.ctx, ['tenant', 'correlation']);
  const ctx = context(input.ctx),
    code = input.currency,
    priceList = id(input.priceList);
  const lines = boundedList(input.lines, maxLines).map((l) => {
    fields(l, ['id', 'variantId', 'quantity']);
    return {
      id: id(l.id),
      variantId: id(l.variantId),
      quantity: l.quantity,
    };
  });
  validatePriceRequest({ ctx, currency: code, priceList, lines, at: 0 }, maxLines, maxQuantity);
  requireValid(lines.every((l) => l.id !== 'freight'));
  const rules = boundedList(input.rules, maxRules).map((rule) => copyRule(rule, code));
  requireValid(new Set(rules.map((rule) => rule.id)).size === rules.length);
  const cartId = id(input.cartId),
    cartVersion = integer(input.cartVersion),
    rulesRevision = id(input.rulesRevision),
    zone = id(input.zone),
    policy = id(input.taxPolicy),
    service = input.service === null ? null : id(input.service);
  return {
    ctx,
    currency: code,
    cartId,
    cartVersion,
    priceList,
    rulesRevision,
    rules,
    lines,
    zone,
    service,
    taxPolicy: policy,
  };
}
