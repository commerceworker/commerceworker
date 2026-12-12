import { checkedVersion, type Prepared, type Snapshot, writeEntity } from '@commerceworker/events';
import {
  boundedList,
  type Context,
  fields,
  identifier,
  natural,
  requireValid,
} from '@commerceworker/util';
import { type CartLimits, cartReadLimits, checkedCartLimits } from './cart-limits.ts';
import { InvalidCartTransitionError } from './invalid-cart-transition-error.ts';

export type { CartLimits } from './cart-limits.ts';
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
function currencyCode(value: unknown): string {
  requireValid(typeof value === 'string' && /^[A-Z]{3}$/.test(value));
  return value;
}
function transition(ok: unknown): asserts ok {
  if (!ok) throw new InvalidCartTransitionError();
}
function lineEdit(input: unknown, maxQuantity: number): LineEdit {
  fields(input, ['kind', 'variantId', 'lineId', 'quantity']);
  const e: Record<string, unknown> = { ...input };
  switch (e.kind) {
    case 'add':
      fields(e, ['kind', 'variantId', 'quantity']);
      return {
        kind: e.kind,
        variantId: identifier(e.variantId),
        quantity: natural(e.quantity, 1, maxQuantity),
      };
    case 'remove':
      fields(e, ['kind', 'lineId']);
      return { kind: e.kind, lineId: identifier(e.lineId) };
    case 'set':
      fields(e, ['kind', 'lineId', 'quantity']);
      return {
        kind: e.kind,
        lineId: identifier(e.lineId),
        quantity: natural(e.quantity, 1, maxQuantity),
      };
    default:
      throw new InvalidCartTransitionError();
  }
}
/**
 * Validates an untrusted cart command against the configured admission limits. Malformed input
 * throws `CommerceError('invalid')` or `InvalidCartTransitionError`; too many edits throw
 * `CapacityError`. Invalid limits configuration throws TypeError or RangeError.
 */
export function cartCommand(action: CartCommand, limits: CartLimits = {}): CartCommand {
  const l = checkedCartLimits(limits);
  fields(action, ['kind', 'currency', 'edits', 'checkoutId', 'quotedVersion']);
  const a: Record<string, unknown> = { ...action };
  switch (a.kind) {
    case 'create':
      fields(a, ['kind', 'currency']);
      return { kind: a.kind, currency: currencyCode(a.currency) };
    case 'edit': {
      fields(a, ['kind', 'edits']);
      requireValid(Array.isArray(a.edits));
      const list: readonly unknown[] = [...boundedList(a.edits as readonly unknown[], l.maxEdits)];
      requireValid(list.length > 0);
      return { kind: a.kind, edits: list.map((e) => lineEdit(e, l.maxQuantity)) };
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
/**
 * Decodes a stored cart against fixed read ceilings. Configured limits apply only when admitting
 * edits, so lowering them never makes an existing cart unreadable. The second argument is
 * accepted for compatibility and ignored.
 */
export function decodeCart(v: unknown, _limits?: CartLimits): Cart {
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
  const lines = boundedList(v.lines, cartReadLimits.maxLines).map((line: unknown) => {
    fields(line, ['id', 'variantId', 'quantity']);
    const id = identifier(line.id);
    requireValid(/^[1-9][0-9]*$/.test(id) && Number(id) <= highWater && !seen.has(id));
    seen.add(id);
    return {
      id,
      variantId: identifier(line.variantId),
      quantity: natural(line.quantity, 1, cartReadLimits.maxQuantity),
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
  const l = checkedCartLimits(limits);
  return applyCartCommand(decodeCart(cart), cartCommand(action, l), at, l);
}
function applyCartCommand(c: Cart, a: CartCommand, at: number, limits: Required<CartLimits>): Cart {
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
  let highWater = c.highWater,
    adds = false;
  for (const e of a.edits) {
    if (e.kind === 'add') {
      adds = true;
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
  // A cart stored under a larger limit can still shrink; only additions must fit the limit.
  requireValid(!adds || lines.size <= limits.maxLines);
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
  const l = checkedCartLimits(limits);
  const key = { kind: 'cart', id: identifier(cartId) };
  checkedVersion(row, key, expected);
  natural(at);
  const a = cartCommand(action, l);
  let result: Cart;
  let before: Cart | undefined;
  if (row) {
    const current = decodeCart(row.value);
    requireValid(
      current.id === key.id && current.tenant === ctx.tenant && current.version === row.version,
    );
    before = current;
    result = applyCartCommand(current, a, at, l);
  } else {
    transition(a.kind === 'create');
    result = {
      tenant: ctx.tenant,
      id: cartId,
      version: 1,
      status: 'open',
      currency: a.currency,
      expiresAt: natural(at + l.ttlMs),
      highWater: 0,
      lines: [],
      checkoutId: null,
      quotedVersion: null,
    };
  }
  const change = writeEntity(ctx, key, expected, result, `cart.${a.kind}`, {
    status: result.status,
    lines: result.lines.length,
    checkoutId: result.checkoutId ?? before?.checkoutId ?? null,
    quotedVersion: result.quotedVersion ?? before?.quotedVersion ?? null,
  });
  const facts = [...change.facts];
  if (a.kind === 'edit' && before) {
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
