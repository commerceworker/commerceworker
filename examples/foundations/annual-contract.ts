import {
  type Command,
  type CommerceStore,
  checkedCommand,
  checkedVersion,
  runCommand,
  writeEntity,
} from '@commerce-primitives/events';
import { currency, parseMoney } from '@commerce-primitives/money';
import { type Context, context, id, requireValid } from '@commerce-primitives/util';

const roles = ['ciso', 'compliance', 'procurement'] as const;
type Role = (typeof roles)[number];
interface AnnualTerms {
  readonly contract: string;
  readonly revision: string;
  readonly annualUsd: string;
}
function annualTerms(input: AnnualTerms) {
  const amount = parseMoney(input.annualUsd, currency('USD'));
  requireValid(amount.minor > 0n);
  return {
    contract: id(input.contract),
    revision: id(input.revision),
    currency: amount.currency,
    minor: String(amount.minor),
  };
}
function approvalKey(contract: string, role: Role) {
  return { kind: `annual_approval_${role}`, id: contract };
}
function bookingKey(contract: string) {
  return { kind: 'annual_booking', id: contract };
}

// The caller authenticates the reviewer and authorizes this role for this tenant and contract.
export async function recordDecision(
  store: CommerceStore,
  command: Command,
  input: AnnualTerms,
  decision: Readonly<{ role: Role; approved: boolean; reviewer: string; evidence: string }>,
  signal: AbortSignal,
): Promise<void> {
  const cmd = checkedCommand(command);
  const terms = annualTerms(input);
  const { role, approved } = decision;
  requireValid(roles.includes(role) && typeof approved === 'boolean');
  const value = {
    ...terms,
    role,
    approved,
    reviewer: id(decision.reviewer),
    evidence: id(decision.evidence),
  };
  const key = approvalKey(terms.contract, role);
  await runCommand(
    store,
    cmd,
    key,
    value,
    async () => {
      const change = writeEntity(cmd.ctx, key, cmd.expected, value, 'approval.recorded', value);
      return {
        change: {
          ...change,
          guards: [...change.guards, { key: bookingKey(terms.contract), expected: 0 }],
        },
        result: {},
      };
    },
    () => ({}),
    signal,
  );
}

// Call only with the authoritative executed annual contract and its stable signature reference.
export async function bookSignedContract(
  store: CommerceStore,
  scope: Context,
  input: AnnualTerms,
  signatureRef: string,
  signal: AbortSignal,
): Promise<void> {
  const ctx = context(scope);
  const terms = annualTerms(input);
  const value = { ...terms, signature: id(signatureRef) };
  const key = bookingKey(terms.contract);
  await runCommand(
    store,
    { ctx, key: id('book'), expected: 0 },
    key,
    value,
    async () => {
      const change = writeEntity(ctx, key, 0, value, 'annual_contract.booked', value);
      const guards = [...change.guards];
      for (const role of roles) {
        const approval = approvalKey(terms.contract, role);
        const row = await store.load(ctx, approval, signal);
        const expected = checkedVersion(row, approval);
        requireValid(
          row &&
            row.value.approved === true &&
            row.value.role === role &&
            row.value.contract === terms.contract &&
            row.value.revision === terms.revision &&
            row.value.currency === terms.currency &&
            row.value.minor === terms.minor,
        );
        guards.push({ key: approval, expected });
      }
      return { change: { ...change, guards }, result: {} };
    },
    () => ({}),
    signal,
  );
}
