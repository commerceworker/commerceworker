import {
  currency,
  decodeMoney,
  encodeMoney,
  type Money,
  money,
  saleCurrency,
} from '@commerceworker/money';
import { boundedList, fields, identifier, natural, requireValid } from '@commerceworker/util';
// One merchandise or freight charge and up to eight additional taxes per position.
export const defaultComponentLimit: number = 101 * 9;
/** Largest configurable component limit. */
export const componentCeiling: number = 10000;
/** Fixed ceiling for decoding stored rows, independent of the configured admission limit. */
export const storedComponentCeiling: number = componentCeiling;
/** Smallest canonical JSON size of one component, used to check limits are coherent. */
export const minComponentBytes: number = 64;
/** Canonical JSON items that one admitted component can contribute to a command digest. */
export function digestItems(components: number): number {
  return components * 12 + 100;
}
export type Amount = Readonly<{ currency: string; minor: string }>;
export type Kind = 'authorize' | 'capture' | 'void' | 'refund';
export type PaymentState =
  | 'authorizing'
  | 'requires_action'
  | 'authorized'
  | 'capturing'
  | 'captured'
  | 'voiding'
  | 'voided'
  | 'failed'
  | 'expired';
export type Component = Readonly<{
  id: string;
  units: number;
  minor: string;
  returned: number;
  reserved: number;
}>;
export type Payment = Readonly<{
  id: string;
  tenant: string;
  account: string;
  version: number;
  state: PaymentState;
  amount: Amount;
  authorization: string | null;
  capture: string | null;
  active: string | null;
  components: readonly Component[];
}>;
export type RefundLine = Readonly<{ component: string; units: number }>;
export type Refund = Readonly<{
  id: string;
  state: 'requested' | 'pending' | 'succeeded' | 'failed' | 'cancelled';
  lines: readonly RefundLine[];
  amount: Amount;
}>;
export type PaymentAction =
  | Readonly<{
      kind: 'authorize';
      paymentId: string;
      account: string;
      amount: Money;
      method: Readonly<{ tenant: string; account: string; vaultId: string }>;
      components: readonly Readonly<{ id: string; units: number; amount: Money }>[];
    }>
  | Readonly<{ kind: 'capture' | 'void'; paymentId: string }>
  | Readonly<{ kind: 'refund'; paymentId: string; refundId: string; lines: readonly RefundLine[] }>;
export type Action =
  | Readonly<{
      kind: 'authorize';
      paymentId: string;
      account: string;
      amount: Amount;
      vaultId: string;
      components: readonly Component[];
    }>
  | Exclude<PaymentAction, { kind: 'authorize' }>;
export type PaymentResult = Readonly<{
  paymentId: string;
  attemptId: string;
  kind: Kind;
  status: 'pending' | 'requires_action' | 'succeeded' | 'failed';
  paymentState: PaymentState;
  paymentVersion: number;
  amount: Amount;
  refundId: string | null;
}>;
export type PrivatePaymentResult = PaymentResult & { readonly challengeRef?: string };

export function amount(value: unknown): Amount {
  fields(value, ['currency', 'minor']);
  requireValid(typeof value.currency === 'string' && typeof value.minor === 'string');
  const m = decodeMoney({ currency: value.currency, minor: value.minor });
  requireValid(m.minor >= 0n);
  return { currency: m.currency, minor: m.minor.toString() };
}
function wire(m: Money): Amount {
  fields(m, ['currency', 'minor']);
  return amount(encodeMoney(m));
}
export function methodRef(value: unknown): string {
  const v = identifier(value);
  requireValid(/^vm_[A-Za-z0-9_-]+$/.test(v));
  return v;
}
function distinct(ids: readonly string[]): void {
  requireValid(ids.length > 0 && new Set(ids).size === ids.length);
}
export function refundLines(lines: readonly RefundLine[], max: number): readonly RefundLine[] {
  const clean = boundedList(lines, max).map((l) => {
    fields(l, ['component', 'units']);
    return { component: identifier(l.component), units: natural(l.units, 1) };
  });
  distinct(clean.map((l) => l.component));
  return clean;
}
export function normalize(a: PaymentAction, tenant: string, max: number): Action {
  requireValid(a && typeof a === 'object');
  const paymentId = identifier(a.paymentId);
  if (a.kind === 'authorize') {
    fields(a, ['kind', 'paymentId', 'account', 'amount', 'method', 'components']);
    fields(a.method, ['tenant', 'account', 'vaultId']);
    const account = identifier(a.account);
    requireValid(a.method.tenant === tenant && a.method.account === account);
    const total = wire(a.amount);
    // A new authorization opens new business: fund and settlement codes are refused. Stored
    // payments in those codes stay readable, capturable, voidable and refundable.
    saleCurrency(total.currency);
    const components = boundedList(a.components, max).map((c) => {
      fields(c, ['id', 'units', 'amount']);
      const m = wire(c.amount);
      requireValid(m.currency === total.currency);
      return {
        id: identifier(c.id),
        units: natural(c.units, 1),
        minor: m.minor,
        returned: 0,
        reserved: 0,
      };
    });
    distinct(components.map((c) => c.id));
    requireValid(
      BigInt(total.minor) > 0n &&
        components.reduce((n, c) => n + BigInt(c.minor), 0n) === BigInt(total.minor),
    );
    return {
      kind: a.kind,
      paymentId,
      account,
      amount: total,
      vaultId: methodRef(a.method.vaultId),
      components,
    };
  }
  if (a.kind === 'refund') {
    fields(a, ['kind', 'paymentId', 'refundId', 'lines']);
    return {
      kind: a.kind,
      paymentId,
      refundId: identifier(a.refundId),
      lines: refundLines(a.lines, max),
    };
  }
  fields(a, ['kind', 'paymentId']);
  requireValid(a.kind === 'capture' || a.kind === 'void');
  return { kind: a.kind, paymentId };
}
export function paymentState(x: unknown): PaymentState {
  requireValid(
    x === 'authorizing' ||
      x === 'requires_action' ||
      x === 'authorized' ||
      x === 'capturing' ||
      x === 'captured' ||
      x === 'voiding' ||
      x === 'voided' ||
      x === 'failed' ||
      x === 'expired',
  );
  return x;
}
export function decodePayment(v: unknown, max: number): Payment {
  fields(v, [
    'id',
    'tenant',
    'account',
    'version',
    'state',
    'amount',
    'authorization',
    'capture',
    'active',
    'components',
  ]);
  const total = amount(v.amount);
  requireValid(Array.isArray(v.components));
  const components = boundedList(v.components, max).map((c: unknown) => {
    fields(c, ['id', 'units', 'minor', 'returned', 'reserved']);
    const units = natural(c.units, 1),
      returned = natural(c.returned, 0, units);
    return {
      id: identifier(c.id),
      units,
      minor: amount({ currency: total.currency, minor: c.minor }).minor,
      returned,
      reserved: natural(c.reserved, 0, units - returned),
    };
  });
  distinct(components.map((c) => c.id));
  requireValid(components.reduce((n, c) => n + BigInt(c.minor), 0n) === BigInt(total.minor));
  const state = paymentState(v.state);
  requireValid((v.capture !== null) === (state === 'captured'));
  requireValid(
    (v.authorization === null) === ['authorizing', 'requires_action', 'failed'].includes(state),
  );
  requireValid(
    (v.active !== null) ===
      ['authorizing', 'requires_action', 'capturing', 'voiding'].includes(state),
  );
  requireValid(
    state === 'captured' || components.every((c) => c.returned === 0 && c.reserved === 0),
  );
  return {
    id: identifier(v.id),
    tenant: identifier(v.tenant),
    account: identifier(v.account),
    version: natural(v.version, 1),
    state,
    amount: total,
    authorization: v.authorization === null ? null : identifier(v.authorization),
    capture: v.capture === null ? null : identifier(v.capture),
    active: v.active === null ? null : identifier(v.active),
    components,
  };
}
export type PaymentFact = 'capture' | 'void' | 'succeeded' | 'declined' | 'expired' | 'challenge';
export function decidePayment(p: PaymentState, f: PaymentFact): PaymentState {
  if (f === 'capture' || f === 'void') {
    requireValid(p === 'authorized');
    return f === 'capture' ? 'capturing' : 'voiding';
  }
  if (f === 'challenge') {
    requireValid(p === 'authorizing' || p === 'requires_action');
    return 'requires_action';
  }
  if (f === 'expired') {
    requireValid(p === 'authorized' || p === 'capturing' || p === 'voiding');
    return 'expired';
  }
  requireValid(f === 'succeeded' || f === 'declined');
  if (p === 'authorizing' || p === 'requires_action')
    return f === 'succeeded' ? 'authorized' : 'failed';
  requireValid(p === 'capturing' || p === 'voiding');
  return f === 'declined' ? 'authorized' : p === 'capturing' ? 'captured' : 'voided';
}
export function decideRefund(
  state: Refund['state'],
  fact: 'reserve' | 'withdraw' | 'succeeded' | 'declined',
): Refund['state'] {
  if (state === 'requested') {
    requireValid(fact === 'reserve' || fact === 'withdraw');
    return fact === 'reserve' ? 'pending' : 'cancelled';
  }
  requireValid(state === 'pending' && (fact === 'succeeded' || fact === 'declined'));
  return fact === 'succeeded' ? 'succeeded' : 'failed';
}
export function refundAllocation(
  p: Payment,
  lines: readonly RefundLine[],
  step: 'reserve' | 'succeeded' | 'declined',
): { readonly components: readonly Component[]; readonly amount: Amount } {
  const moves = new Map(lines.map((l) => [l.component, l.units]));
  let minor = 0n;
  const components = p.components.map((c) => {
    const qty = moves.get(c.id);
    if (qty === undefined) return c;
    moves.delete(c.id);
    // Serialize refunds touching the same original component so a failed request cannot move a rounding remainder.
    requireValid(
      (step === 'reserve' ? c.reserved === 0 : c.reserved === qty) && qty <= c.units - c.returned,
    );
    const entitled = (q: number) => (BigInt(c.minor) * BigInt(q)) / BigInt(c.units);
    minor += entitled(c.returned + qty) - entitled(c.returned);
    return {
      ...c,
      returned: c.returned + (step === 'succeeded' ? qty : 0),
      reserved: step === 'reserve' ? qty : 0,
    };
  });
  requireValid(!moves.size);
  return { components, amount: { ...encodeMoney(money(minor, currency(p.amount.currency))) } };
}
export type StoredRefund = Refund & Readonly<{ attemptId: string; paymentId: string }>;
export function decodeRefund(v: unknown, max: number): StoredRefund {
  fields(v, ['id', 'state', 'attemptId', 'paymentId', 'amount', 'lines']);
  const state = v.state;
  requireValid(
    state === 'requested' ||
      state === 'pending' ||
      state === 'succeeded' ||
      state === 'failed' ||
      state === 'cancelled',
  );
  requireValid(Array.isArray(v.lines));
  return {
    id: identifier(v.id),
    state,
    attemptId: identifier(v.attemptId),
    paymentId: identifier(v.paymentId),
    amount: amount(v.amount),
    lines: refundLines(v.lines, max),
  };
}
