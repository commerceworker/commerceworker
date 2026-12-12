import {
  type Command,
  type CommerceStore,
  checkedCommand,
  checkedVersion,
  runCommand,
  writeEntity,
} from '@commerceworker/events';
import { currency, parseMoney } from '@commerceworker/money';
import { type Context, context, fields, id, identifier, requireValid } from '@commerceworker/util';

const roles = ['ciso', 'compliance', 'procurement'] as const;
type Role = (typeof roles)[number];
interface AnnualTerms {
  readonly contract: string;
  readonly revision: string;
  readonly annualUsd: string;
}
function annualTerms(input: AnnualTerms) {
  fields(input, ['contract', 'revision', 'annualUsd']);
  const { contract, revision, annualUsd } = input;
  requireValid(typeof annualUsd === 'string');
  const amount = parseMoney(annualUsd, currency('USD'));
  requireValid(amount.minor > 0n);
  return {
    contract: identifier(contract),
    revision: identifier(revision),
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
  fields(decision, ['role', 'approved', 'reviewer', 'evidence']);
  const { role, approved, reviewer, evidence } = decision;
  requireValid(roles.includes(role as Role) && typeof approved === 'boolean');
  const value = {
    ...terms,
    role: role as Role,
    approved,
    reviewer: identifier(reviewer),
    evidence: identifier(evidence),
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
  const value = { ...terms, signature: identifier(signatureRef) };
  const key = bookingKey(terms.contract);
  await runCommand(
    store,
    { ctx, key: id('book'), expected: 0 },
    key,
    value,
    async (active) => {
      const change = writeEntity(ctx, key, 0, value, 'annual_contract.booked', value);
      const guards = [...change.guards];
      for (const role of roles) {
        const approval = approvalKey(terms.contract, role);
        const row = await store.load(ctx, approval, active);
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
