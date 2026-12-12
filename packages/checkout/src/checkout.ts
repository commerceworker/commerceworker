import { type Command, type EntityKey, type Mutation, writeEntity } from '@commerceworker/events';
import type { HoldLine } from '@commerceworker/inventory';
import { archiveQuote, paymentComponents } from '@commerceworker/order';
import type { PaymentAction } from '@commerceworker/payment';
import type { Quote, QuoteRequest } from '@commerceworker/pricing';
import {
  boundedList,
  type Context,
  fields,
  id,
  identifier,
  natural,
  requireValid,
} from '@commerceworker/util';

export type CheckoutState =
  | 'draft'
  | 'quoted'
  | 'processing'
  | 'awaiting_action'
  | 'compensating'
  | 'completed'
  | 'failed'
  | 'expired'
  | 'cancelled';
export type Checkout = Readonly<{
  id: string;
  tenant: string;
  cartId: string;
  version: number;
  state: CheckoutState;
  deadline: number;
  quoteDigest: string | null;
  cartVersion: number | null;
  attemptId: string | null;
  target: 'failed' | 'expired' | 'cancelled' | null;
}>;
export type CheckoutResult = Checkout & Readonly<{ challengeRef?: string }>;
export type Allocation = Readonly<{ lineId: string; location: string; quantity: number }>;
export type CheckoutMethod = Extract<PaymentAction, { kind: 'authorize' }>['method'];
export type CheckoutCommand =
  | Readonly<{ kind: 'create'; cartId: string }>
  | Readonly<{ kind: 'quote'; request: QuoteRequest }>
  | Readonly<{
      kind: 'accept';
      digest: string;
      allocations: readonly Allocation[];
      method: CheckoutMethod | null;
    }>
  | Readonly<{ kind: 'cancel' }>;
export function checkoutState(value: unknown): Checkout {
  fields(value, [
    'id',
    'tenant',
    'cartId',
    'version',
    'state',
    'deadline',
    'quoteDigest',
    'cartVersion',
    'attemptId',
    'target',
  ]);
  const { state, target } = value;
  requireValid(
    state === 'draft' ||
      state === 'quoted' ||
      state === 'processing' ||
      state === 'awaiting_action' ||
      state === 'compensating' ||
      state === 'completed' ||
      state === 'failed' ||
      state === 'expired' ||
      state === 'cancelled',
  );
  requireValid(
    target === null || target === 'cancelled' || target === 'expired' || target === 'failed',
  );
  requireValid((state === 'compensating') === (target !== null));
  const digest = value.quoteDigest;
  requireValid(digest === null || (typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest)));
  return {
    id: identifier(value.id),
    tenant: identifier(value.tenant),
    cartId: identifier(value.cartId),
    version: natural(value.version, 1),
    state,
    target,
    deadline: natural(value.deadline),
    quoteDigest: digest,
    cartVersion: value.cartVersion === null ? null : natural(value.cartVersion, 1),
    attemptId: value.attemptId === null ? null : identifier(value.attemptId),
  };
}
export function decideCheckout(from: CheckoutState, to: CheckoutState): void {
  const valid: Readonly<Record<CheckoutState, readonly CheckoutState[]>> = {
    draft: ['quoted', 'cancelled', 'expired'],
    quoted: ['quoted', 'processing', 'cancelled', 'expired'],
    processing: ['awaiting_action', 'completed', 'compensating'],
    awaiting_action: ['processing', 'compensating'],
    compensating: ['failed', 'cancelled', 'expired'],
    expired: [],
    failed: [],
    cancelled: [],
    completed: [],
  };
  requireValid(valid[from].includes(to));
}
export function acceptInput(
  a: Extract<CheckoutCommand, { kind: 'accept' }>,
  ctx: Context,
  limit: number,
): typeof a {
  fields(a, ['kind', 'digest', 'allocations', 'method']);
  requireValid(typeof a.digest === 'string' && /^[a-f0-9]{64}$/.test(a.digest));
  const allocations = boundedList(a.allocations, limit).map((l) => {
    fields(l, ['lineId', 'location', 'quantity']);
    return {
      lineId: identifier(l.lineId),
      location: identifier(l.location),
      quantity: natural(l.quantity, 1),
    };
  });
  if (a.method === null) return { kind: 'accept', digest: a.digest, allocations, method: null };
  fields(a.method, ['tenant', 'account', 'vaultId']);
  requireValid(
    a.method.tenant === ctx.tenant && /^vm_[A-Za-z0-9_-]+$/.test(identifier(a.method.vaultId)),
  );
  return {
    kind: 'accept',
    digest: a.digest,
    allocations,
    method: {
      tenant: ctx.tenant,
      account: identifier(a.method.account),
      vaultId: a.method.vaultId,
    },
  };
}
export function holdLines(q: Quote, allocations: readonly Allocation[]): readonly HoldLine[] {
  const lines = new Map(q.lines.map((l) => [l.id, l])),
    remaining = new Map(q.lines.map((l) => [l.id, l.quantity]));
  const physical = allocations.map((l) => {
    const item = lines.get(l.lineId);
    requireValid(item?.kind === 'physical');
    remaining.set(item.id, natural(remaining.get(item.id)! - l.quantity));
    return { kind: 'physical' as const, ...l, sku: item.sku };
  });
  requireValid(q.lines.every((l) => l.kind === 'digital' || remaining.get(l.id) === 0));
  if (physical.length) return physical;
  return q.lines.map((l) => ({ kind: 'digital', lineId: l.id, quantity: l.quantity }));
}
/**
 * The payment components for a quote. Order placement requires exactly the set that
 * `paymentComponents` derives from the archived quote, so this cross-checks against it: any
 * drift fails here, before authorization, instead of at placement after the charge.
 */
export function chargeComponents(
  q: Quote,
  maxLines: number,
): Extract<PaymentAction, { kind: 'authorize' }>['components'] {
  const quantities = new Map(q.lines.map((l) => [l.id, l.quantity]));
  const components = [
    ...q.lines.map((l, i) => ({ id: `line_${i}`, amount: l.net, units: l.quantity })),
    ...(q.service ? [{ id: 'freight', amount: q.freight.charge, units: 1 }] : []),
    ...q.taxes.flatMap((t, i) =>
      t.inclusion === 'additional'
        ? [{ id: `tax_${i}`, amount: t.amount, units: quantities.get(t.lineId) ?? 1 }]
        : [],
    ),
  ];
  const expected = paymentComponents(archiveQuote(q, maxLines));
  requireValid(
    expected.length === components.length &&
      expected.every((e, i) => {
        const c = components[i];
        return (
          c !== undefined &&
          c.id === e.id &&
          c.units === e.units &&
          c.amount.minor === BigInt(e.minor) &&
          c.amount.currency === q.currency
        );
      }),
  );
  return components;
}
export function guard(ctx: Context, kind: string, id: string, expected: number): Mutation {
  return {
    tenant: ctx.tenant,
    guards: [{ key: { kind, id }, expected }],
    writes: [],
    facts: [],
    due: [],
  };
}
export function entityKey(kind: string, value: string): EntityKey {
  return { kind, id: identifier(value) };
}
export function authorizationCommand(ctx: Context): Command {
  return { ctx, expected: 0, key: id('checkout_authorize') };
}
/** Decodes a stored checkout and checks it belongs to this tenant, ID and revision. */
export function checkoutAt(
  value: unknown,
  ctx: Context,
  checkoutId: string,
  version: number,
): Checkout {
  const result = checkoutState(value);
  requireValid(
    result.id === checkoutId && result.tenant === ctx.tenant && result.version === version,
  );
  return result;
}
/** Writes the next checkout revision and its recovery due entry. A null `dueAt` clears it. */
export function checkoutChange(
  ctx: Context,
  before: Checkout | null,
  next: Checkout,
  dueAt: number | null,
): Mutation {
  if (before) decideCheckout(before.state, next.state);
  const k = entityKey('checkout', next.id);
  return {
    ...writeEntity(ctx, k, before?.version ?? 0, next, `checkout.${next.state}`, {
      cartId: next.cartId,
      state: next.state,
      target: next.target,
      quoteDigest: next.quoteDigest,
    }),
    due: [{ queue: CHECKOUT_RECOVERY_QUEUE, key: k, dueAt }],
  };
}
export const CHECKOUT_RECOVERY_QUEUE = 'checkout_recovery';
