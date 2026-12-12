import type { Mutation } from '@commerce-primitives/events';
import type { HoldLine } from '@commerce-primitives/inventory';
import type { PaymentAction } from '@commerce-primitives/payment';
import type { Quote, QuoteRequest } from '@commerce-primitives/pricing';
import {
  boundedList,
  type Context,
  fields,
  identifier,
  natural,
  requireValid,
} from '@commerce-primitives/util';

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
  const digital = q.lines
    .filter((l) => l.kind === 'digital')
    .map((l) => ({ kind: 'digital' as const, lineId: l.id, quantity: l.quantity }));
  requireValid(q.lines.every((l) => l.kind === 'digital' || remaining.get(l.id) === 0));
  return [...physical, ...digital];
}
export function chargeComponents(
  q: Quote,
): Extract<PaymentAction, { kind: 'authorize' }>['components'] {
  const quantities = new Map(q.lines.map((l) => [l.id, l.quantity]));
  return [
    ...q.lines.map((l, i) => ({ id: `line_${i}`, amount: l.net, units: l.quantity })),
    ...(q.service ? [{ id: 'freight', amount: q.freight.charge, units: 1 }] : []),
    ...q.taxes.flatMap((t, i) =>
      t.inclusion === 'additional'
        ? [{ id: `tax_${i}`, amount: t.amount, units: quantities.get(t.lineId) ?? 1 }]
        : [],
    ),
  ];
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
