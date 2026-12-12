import {
  type Command,
  checkedVersion,
  type EntityKey,
  type Mutation,
  type Snapshot,
  writeEntity,
} from '@commerceworker/events';
import {
  type Context,
  fields,
  id,
  identifier,
  isIdentifier,
  requireValid,
} from '@commerceworker/util';
import { paymentAttemptId } from './attempt.ts';
import type { Payment, PaymentResult, RefundLine } from './model.ts';

/**
 * Names the caller's compensation records. Reversal attempt IDs derive from
 * `${commandPrefix}_${paymentVersion}`, and a pending reversal refund is recorded under
 * `workKind` with the `workFact` audit fact, in the same commit that starts the refund.
 */
export interface ReversalNames {
  readonly commandPrefix: string;
  readonly workKind: string;
  readonly workFact: string;
}
/** Names used by `@commerceworker/order` cancellation. Kept as the default for stored data. */
export const defaultReversalNames: ReversalNames = Object.freeze({
  commandPrefix: 'order_cancel',
  workKind: 'order_refund_work',
  workFact: 'order.refund_scheduled',
});
export function reversalNames(input: Partial<ReversalNames> = {}): ReversalNames {
  if (input === null || typeof input !== 'object') throw new TypeError('Invalid reversal names');
  for (const name of Object.keys(input))
    if (!['commandPrefix', 'workKind', 'workFact'].includes(name))
      throw new TypeError('Unknown reversal name');
  const names = { ...defaultReversalNames, ...input };
  // Leave room for `_${version}` within an identifier.
  if (!isIdentifier(names.commandPrefix) || names.commandPrefix.length > 100)
    throw new TypeError('Invalid reversal command prefix');
  if (!isIdentifier(names.workKind)) throw new TypeError('Invalid reversal work kind');
  if (
    typeof names.workFact !== 'string' ||
    !/^[a-z][a-z0-9_]{0,62}\.[a-z0-9_]{1,64}$/.test(names.workFact)
  )
    throw new TypeError('Invalid reversal work fact');
  return Object.freeze(names);
}

/** The payment operations a reversal drives. The payment service supplies them. */
export interface ReversalOperations {
  attempt(ctx: Context, attemptId: string, s: AbortSignal): Promise<PaymentResult | null>;
  reconcile(ctx: Context, attemptId: string, account: string, s: AbortSignal): Promise<unknown>;
  row(ctx: Context, key: EntityKey, s: AbortSignal): Promise<Snapshot | null>;
  start(
    command: Command,
    action:
      | Readonly<{ kind: 'void'; paymentId: string }>
      | Readonly<{
          kind: 'refund';
          paymentId: string;
          refundId: string;
          lines: readonly RefundLine[];
        }>,
    attemptId: string,
    extra: readonly Mutation[],
    s: AbortSignal,
  ): Promise<unknown>;
}

/**
 * Advances compensation for a payment one step: finish the active operation, void an
 * authorization, or refund every unreturned unit. Each step is a deterministic attempt keyed by
 * the payment version, so concurrent workers converge on one processor effect.
 */
export class PaymentReversal {
  readonly names: ReversalNames;
  #ops: ReversalOperations;
  constructor(ops: ReversalOperations, names: Partial<ReversalNames> = {}) {
    if (
      typeof ops?.attempt !== 'function' ||
      typeof ops.reconcile !== 'function' ||
      typeof ops.row !== 'function' ||
      typeof ops.start !== 'function'
    )
      throw new TypeError('Invalid reversal operations');
    this.#ops = ops;
    this.names = reversalNames(names);
  }
  /** Reversal attempt IDs are prefixed so their refund records never collide with caller refunds. */
  static isReversal(attemptId: string): boolean {
    return attemptId.startsWith('reversal_');
  }
  async advance(ctx: Context, p: Payment, s: AbortSignal): Promise<void> {
    if (p.active) {
      await this.#ops.reconcile(ctx, p.active, p.account, s);
      return;
    }
    const command: Command = {
      ctx,
      expected: p.version,
      key: id(`${this.names.commandPrefix}_${p.version}`),
    };
    const attemptId = `reversal_${await paymentAttemptId(command, p.id, s)}`;
    if (p.state === 'authorized') {
      await this.#ops.start(command, { kind: 'void', paymentId: p.id }, attemptId, [], s);
      return;
    }
    requireValid(p.state === 'captured');
    const workKey: EntityKey = { kind: this.names.workKind, id: identifier(p.id) };
    const work = await this.#ops.row(ctx, workKey, s);
    checkedVersion(work, workKey);
    // A pending refund's quantities stay fenced until the payment recovery worker settles it.
    if (p.components.some((c) => c.reserved)) {
      if (work) {
        const scheduled = decodeReversalWork(work.value);
        const attempt = await this.#ops.attempt(ctx, scheduled, s);
        if (
          attempt?.paymentId === p.id &&
          attempt.kind === 'refund' &&
          attempt.status === 'pending'
        )
          await this.#ops.reconcile(ctx, scheduled, p.account, s);
      }
      return;
    }
    const lines = p.components
      .filter((c) => c.returned < c.units)
      .map((c) => ({ component: c.id, units: c.units - c.returned }));
    if (!lines.length) return;
    const schedule = writeEntity(
      ctx,
      workKey,
      work?.version ?? 0,
      { attemptId },
      this.names.workFact,
      { attemptId },
    );
    await this.#ops.start(
      command,
      { kind: 'refund', paymentId: p.id, refundId: attemptId, lines },
      attemptId,
      [schedule],
      s,
    );
  }
}
function decodeReversalWork(v: unknown): string {
  fields(v, ['attemptId']);
  return identifier(v.attemptId);
}
