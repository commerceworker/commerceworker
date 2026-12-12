import {
  checkedVersion,
  type Prepared,
  type Snapshot,
  writeEntity,
} from '@commerce-primitives/events';
import {
  boundedList,
  type Context,
  fields,
  identifier,
  natural,
  requireValid,
} from '@commerce-primitives/util';
import { InvalidCartTransitionError } from './invalid-cart-transition-error.ts';
export type CartLine = Readonly<{ id: string; variantId: string; quantity: number }>;
export type Cart = Readonly<{
  id: string;
  tenant: string;
  version: number;
  currency: string;
  status: 'open' | 'locked' | 'converted' | 'expired' | 'cancelled';
  expiresAt: number;
  highWater: number;
  lines: readonly CartLine[];
  checkoutId: string | null;
  quotedVersion: number | null;
}>;
export type LineEdit =
  | Readonly<{ kind: 'add'; variantId: string; quantity: number }>
  | Readonly<{ kind: 'set'; lineId: string; quantity: number }>
  | Readonly<{ kind: 'remove'; lineId: string }>;
export type CartCommand =
  | Readonly<{ kind: 'create'; currency: string }>
  | Readonly<{ kind: 'edit'; edits: readonly LineEdit[] }>
  | Readonly<{ kind: 'lock'; checkoutId: string; quotedVersion: number }>
  | Readonly<{ kind: 'convert' | 'unlock'; checkoutId: string }>
  | Readonly<{ kind: 'expire' | 'cancel' }>;
export interface CartLimits {
  readonly maxLines?: number;
  readonly maxQuantity?: number;
  readonly maxEdits?: number;
  readonly ttlMs?: number;
}
function currencyCode(value: unknown): string {
  requireValid(typeof value === 'string' && /^[A-Z]{3}$/.test(value));
  return value;
}
function transition(ok: unknown): asserts ok {
  if (!ok) throw new InvalidCartTransitionError();
}
export function cartCommand(a: CartCommand, l: CartLimits): CartCommand {
  switch (a.kind) {
    case 'create':
      fields(a, ['kind', 'currency']);
      return { kind: a.kind, currency: currencyCode(a.currency) };
    case 'edit': {
      fields(a, ['kind', 'edits']);
      requireValid(boundedList(a.edits, l.maxEdits ?? 100).length > 0);
      const edits = a.edits.map((e): LineEdit => {
        switch (e.kind) {
          case 'add':
            fields(e, ['kind', 'variantId', 'quantity']);
            return {
              kind: e.kind,
              variantId: identifier(e.variantId),
              quantity: natural(e.quantity, 1, l.maxQuantity ?? 9999),
            };
          case 'remove':
            fields(e, ['kind', 'lineId']);
            return { kind: e.kind, lineId: identifier(e.lineId) };
          case 'set':
            fields(e, ['kind', 'lineId', 'quantity']);
            return {
              kind: e.kind,
              lineId: identifier(e.lineId),
              quantity: natural(e.quantity, 1, l.maxQuantity ?? 9999),
            };
          default:
            throw new InvalidCartTransitionError();
        }
      });
      return { kind: a.kind, edits };
    }
    case 'lock':
      fields(a, ['kind', 'checkoutId', 'quotedVersion']);
      return {
        kind: a.kind,
        checkoutId: identifier(a.checkoutId),
        quotedVersion: natural(a.quotedVersion, 1),
      };
    case 'unlock':
    case 'convert':
      fields(a, ['kind', 'checkoutId']);
      return { kind: a.kind, checkoutId: identifier(a.checkoutId) };
    case 'cancel':
    case 'expire':
      fields(a, ['kind']);
      return { kind: a.kind };
    default:
      throw new InvalidCartTransitionError();
  }
}
export function decodeCart(v: unknown, l: CartLimits = {}): Cart {
  fields(v, [
    'id',
    'tenant',
    'version',
    'currency',
    'status',
    'expiresAt',
    'highWater',
    'lines',
    'checkoutId',
    'quotedVersion',
  ]);
  const status = v.status;
  requireValid(
    status === 'open' ||
      status === 'locked' ||
      status === 'converted' ||
      status === 'expired' ||
      status === 'cancelled',
  );
  const highWater = natural(v.highWater);
  const version = natural(v.version, 1);
  requireValid(Array.isArray(v.lines));
  const seen = new Set<string>();
  const lines = boundedList(v.lines, l.maxLines ?? 100).map((line: unknown) => {
    fields(line, ['id', 'variantId', 'quantity']);
    const id = identifier(line.id);
    requireValid(/^[1-9][0-9]*$/.test(id) && Number(id) <= highWater && !seen.has(id));
    seen.add(id);
    return {
      id,
      variantId: identifier(line.variantId),
      quantity: natural(line.quantity, 1, l.maxQuantity ?? 9999),
    };
  });
  const locked = status === 'locked' || status === 'converted';
  const quotedVersion = locked ? natural(v.quotedVersion, 1, version - 1) : null;
  if (locked) {
    requireValid(lines.length > 0 && quotedVersion === version - (status === 'locked' ? 1 : 2));
  } else requireValid(v.checkoutId === null && v.quotedVersion === null);
  return {
    id: identifier(v.id),
    tenant: identifier(v.tenant),
    version,
    currency: currencyCode(v.currency),
    expiresAt: natural(v.expiresAt),
    highWater,
    lines,
    status,
    checkoutId: locked ? identifier(v.checkoutId) : null,
    quotedVersion,
  };
}
export function decideCart(
  cart: Cart,
  action: CartCommand,
  at: number,
  limits: CartLimits = {},
): Cart {
  return applyCartCommand(decodeCart(cart, limits), cartCommand(action, limits), at, limits);
}
function applyCartCommand(c: Cart, a: CartCommand, at: number, limits: CartLimits): Cart {
  natural(at);
  const next = { ...c, version: natural(c.version + 1) };
  if (c.status === 'locked') {
    transition((a.kind === 'unlock' || a.kind === 'convert') && a.checkoutId === c.checkoutId);
    if (a.kind === 'convert') {
      transition(at < c.expiresAt);
      return { ...next, status: 'converted' };
    }
    return {
      ...next,
      status: at < c.expiresAt ? 'open' : 'expired',
      checkoutId: null,
      quotedVersion: null,
    };
  }
  transition(c.status === 'open');
  if (a.kind === 'expire') {
    transition(at >= c.expiresAt);
    return { ...next, status: 'expired' };
  }
  transition(at < c.expiresAt);
  if (a.kind === 'cancel') return { ...next, status: 'cancelled' };
  if (a.kind === 'lock') {
    transition(c.lines.length && a.quotedVersion === c.version);
    return { ...next, status: 'locked', checkoutId: a.checkoutId, quotedVersion: a.quotedVersion };
  }
  transition(a.kind === 'edit');
  const lines = new Map<string, CartLine>();
  for (const line of c.lines) lines.set(line.id, line);
  const touched = new Set<string>();
  let highWater = c.highWater;
  for (const e of a.edits) {
    if (e.kind === 'add') {
      const id = String(natural(++highWater));
      lines.set(id, { id, variantId: e.variantId, quantity: e.quantity });
      continue;
    }
    const old = lines.get(e.lineId);
    requireValid(old && Number(e.lineId) <= c.highWater && !touched.has(e.lineId));
    touched.add(e.lineId);
    if (e.kind === 'remove') lines.delete(e.lineId);
    else lines.set(e.lineId, { ...old, quantity: e.quantity });
  }
  requireValid(lines.size <= (limits.maxLines ?? 100));
  return { ...next, highWater, lines: [...lines.values()] };
}
export function prepareCart(
  ctx: Context,
  cartId: string,
  expected: number,
  row: Snapshot | null,
  action: CartCommand,
  at: number,
  limits: CartLimits = {},
): Prepared<Cart> {
  const key = { kind: 'cart', id: identifier(cartId) };
  checkedVersion(row, key, expected);
  natural(at);
  let result: Cart;
  let before: Cart | undefined;
  if (row) {
    const current = decodeCart(row.value, limits);
    requireValid(
      current.id === key.id && current.tenant === ctx.tenant && current.version === row.version,
    );
    before = current;
    result = applyCartCommand(current, cartCommand(action, limits), at, limits);
  } else {
    const a = cartCommand(action, limits);
    transition(a.kind === 'create');
    result = {
      tenant: ctx.tenant,
      id: cartId,
      version: 1,
      status: 'open',
      currency: a.currency,
      expiresAt: natural(at + natural(limits.ttlMs ?? 86400000, 1)),
      highWater: 0,
      lines: [],
      checkoutId: null,
      quotedVersion: null,
    };
  }
  const change = writeEntity(ctx, key, expected, result, `cart.${action.kind}`, {
    status: result.status,
    lines: result.lines.length,
    checkoutId: result.checkoutId ?? before?.checkoutId ?? null,
    quotedVersion: result.quotedVersion ?? before?.quotedVersion ?? null,
  });
  const facts = [...change.facts];
  if (action.kind === 'edit' && before) {
    const old = new Map<string, CartLine>();
    for (const line of before.lines) old.set(line.id, line);
    for (const line of result.lines) {
      const previous = old.get(line.id);
      if (previous?.quantity !== line.quantity)
        facts.push({
          key,
          schemaVersion: 1,
          type: previous ? 'cart.line_updated' : 'cart.line_added',
          payload: { ...line, previousQuantity: previous?.quantity ?? 0 },
        });
      old.delete(line.id);
    }
    for (const line of old.values())
      facts.push({ key, schemaVersion: 1, type: 'cart.line_removed', payload: { ...line } });
  }
  const expired = result.status === 'expired';
  return {
    result,
    change: {
      ...change,
      facts,
      ...(expired ? { validFrom: result.expiresAt } : { validUntil: result.expiresAt }),
      due: [
        { queue: 'cart_expiry', key, dueAt: result.status === 'open' ? result.expiresAt : null },
      ],
    },
  };
}
