import { fields, identifier, natural, requireValid } from '@commerceworker/util';
import { type Amount, amount, type Kind, methodRef } from './model.ts';
export type AttemptLookup = Readonly<{
  tenant: string;
  account: string;
  paymentId: string;
  attemptId: string;
  kind: Kind;
  amount: Amount;
  parent: string | null;
}>;
export type ProcessorCommand = Omit<AttemptLookup, 'kind' | 'parent'> &
  Readonly<{ submitBefore: number }> &
  (
    | Readonly<{ kind: 'authorize'; parent: null; vaultId: string }>
    | Readonly<{ kind: Exclude<Kind, 'authorize'>; parent: string; vaultId: null }>
  );
export type Outcome =
  | 'missing'
  | 'unknown'
  | 'pending'
  | 'challenge'
  | 'succeeded'
  | 'declined'
  | 'expired';
export type ProcessorOutcome = AttemptLookup &
  (
    | Readonly<{ status: 'succeeded'; externalId: string; challengeRef?: never }>
    | Readonly<{ status: 'challenge'; challengeRef: string; externalId?: never }>
    | Readonly<{ status: 'expired'; externalId?: string; challengeRef?: never }>
    | Readonly<{
        status: 'missing' | 'unknown' | 'pending' | 'declined';
        externalId?: never;
        challengeRef?: never;
      }>
  );
export interface PaymentProvider {
  readonly retentionMs: number;
  submit(input: ProcessorCommand, signal: AbortSignal): Promise<ProcessorOutcome>;
  lookup(input: AttemptLookup, signal: AbortSignal): Promise<ProcessorOutcome>;
}
export function lookupInput(v: AttemptLookup): AttemptLookup {
  requireValid(
    v.kind === 'authorize' || v.kind === 'capture' || v.kind === 'void' || v.kind === 'refund',
  );
  const parent = v.parent === null ? null : identifier(v.parent);
  requireValid((v.kind === 'authorize') === (parent === null));
  return {
    tenant: identifier(v.tenant),
    account: identifier(v.account),
    paymentId: identifier(v.paymentId),
    attemptId: identifier(v.attemptId),
    kind: v.kind,
    amount: amount(v.amount),
    parent,
  };
}
export function processorCommand(
  v: AttemptLookup & { readonly vaultId: string | null; readonly submitBefore: number },
): ProcessorCommand {
  fields(v, [
    'tenant',
    'account',
    'paymentId',
    'attemptId',
    'kind',
    'amount',
    'parent',
    'vaultId',
    'submitBefore',
  ]);
  const lookup = lookupInput(v);
  requireValid(v.kind === 'authorize' || v.vaultId === null);
  const submitBefore = natural(v.submitBefore);
  if (lookup.kind === 'authorize')
    return {
      ...lookup,
      kind: lookup.kind,
      parent: null,
      vaultId: methodRef(v.vaultId),
      submitBefore,
    };
  return {
    ...lookup,
    kind: lookup.kind,
    parent: identifier(lookup.parent),
    vaultId: null,
    submitBefore,
  };
}
export function outcome(v: ProcessorOutcome, expected: AttemptLookup): ProcessorOutcome {
  fields(v, [
    'tenant',
    'account',
    'paymentId',
    'attemptId',
    'kind',
    'amount',
    'parent',
    'status',
    'externalId',
    'challengeRef',
  ]);
  const actual = lookupInput(v);
  requireValid(
    actual.tenant === expected.tenant &&
      actual.account === expected.account &&
      actual.paymentId === expected.paymentId &&
      actual.attemptId === expected.attemptId &&
      actual.kind === expected.kind &&
      actual.parent === expected.parent &&
      actual.amount.minor === expected.amount.minor &&
      actual.amount.currency === expected.amount.currency,
  );
  const status = v.status;
  requireValid(
    status === 'missing' ||
      status === 'unknown' ||
      status === 'pending' ||
      status === 'challenge' ||
      status === 'succeeded' ||
      status === 'declined' ||
      status === 'expired',
  );
  requireValid(status !== 'challenge' || expected.kind === 'authorize');
  requireValid(status !== 'expired' || expected.kind !== 'refund');
  if (status === 'succeeded' || (status === 'expired' && expected.kind === 'authorize'))
    return { ...actual, status, externalId: identifier(v.externalId) };
  if (status === 'challenge')
    return { ...actual, status, challengeRef: identifier(v.challengeRef) };
  return { ...actual, status };
}
