import { type Currency, nonnegative, roundRatio } from '@commerceworker/money';
import type { PromotionRule } from '@commerceworker/promotion';
import {
  boundedList,
  context,
  fields,
  identifier,
  natural,
  requireValid,
} from '@commerceworker/util';
import { type QuoteRequest, validatePriceRequest } from './index.ts';

function copyRule(r: PromotionRule, code: Currency): PromotionRule {
  const allowed = ['kind', 'id', 'priority', 'startsAt', 'endsAt', 'group', 'variantId'];
  // Check the shape before reading the discriminant. fields() admits only data properties.
  fields(r, [...allowed, 'amount', 'bps', 'rounding']);
  fields(r, r.kind === 'fixed' ? [...allowed, 'amount'] : [...allowed, 'bps', 'rounding']);
  const { group, variantId } = r;
  const startsAt = natural(r.startsAt, 0);
  const common = {
    id: identifier(r.id),
    priority: natural(r.priority, 0),
    startsAt,
    endsAt: natural(r.endsAt, startsAt + 1),
    ...(group !== undefined ? { group: identifier(group) } : {}),
    ...(variantId !== undefined ? { variantId: identifier(variantId) } : {}),
  };
  if (r.kind === 'fixed') {
    const amount = r.amount;
    fields(amount, ['minor', 'currency']);
    return { ...common, kind: r.kind, amount: nonnegative(amount, code) };
  }
  requireValid(r.kind === 'percentage');
  const rounding = r.rounding;
  roundRatio(0n, 1n, rounding);
  return { ...common, kind: r.kind, bps: natural(r.bps, 0, 10000), rounding };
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
    'offer',
    'taxPolicy',
  ]);
  fields(input.ctx, ['tenant', 'correlation']);
  const ctx = context(input.ctx),
    code = input.currency,
    priceList = identifier(input.priceList);
  const lines = boundedList(input.lines, maxLines).map((l) => {
    fields(l, ['id', 'variantId', 'quantity']);
    return {
      id: identifier(l.id),
      variantId: identifier(l.variantId),
      quantity: l.quantity,
    };
  });
  validatePriceRequest({ ctx, currency: code, priceList, lines, at: 0 }, maxLines, maxQuantity);
  requireValid(lines.every((l) => l.id !== 'freight'));
  const rules = boundedList(input.rules, maxRules).map((rule) => copyRule(rule, code));
  requireValid(new Set(rules.map((rule) => rule.id)).size === rules.length);
  const cartId = identifier(input.cartId),
    cartVersion = natural(input.cartVersion, 1),
    rulesRevision = identifier(input.rulesRevision),
    zone = identifier(input.zone),
    policy = identifier(input.taxPolicy),
    service = input.service === null ? null : identifier(input.service);
  // Normalized away when it names the default offer, so such requests keep their digests.
  const chosen = input.offer ?? null;
  requireValid(service !== null || chosen === null);
  const offer = chosen === null ? service : identifier(chosen);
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
    ...(offer !== service ? { offer } : {}),
    taxPolicy: policy,
  };
}
