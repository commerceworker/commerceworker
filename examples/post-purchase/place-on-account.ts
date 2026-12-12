import {
  type CommerceStore,
  checkedVersion,
  commandDigest,
  encodeCanonicalJson,
  IdempotencyConflictError,
  mergeMutations,
  runCommand,
  VersionConflictError,
  writeEntity,
} from '@commerce-primitives/events';
import type { InventoryService } from '@commerce-primitives/inventory';
import { archiveQuote } from '@commerce-primitives/order';
import { type Quote, quoteDigest } from '@commerce-primitives/pricing';
import {
  type Clock,
  CommerceError,
  type Context,
  checkAbort,
  context,
  id,
  requireValid,
} from '@commerce-primitives/util';
import {
  type CreditAuthority,
  type CreditRequest,
  cancelCredit,
  creditRequest,
  creditRequestId,
  requestCredit,
} from './purchase-credit.ts';
import { verifyPurchaseStock } from './purchase-stock.ts';

export async function placeOnAccount(
  services: Readonly<{
    store: CommerceStore;
    inventory: InventoryService;
    credit: CreditAuthority;
    clock: Clock;
  }>,
  scope: Context,
  input: CreditRequest,
  accepted: Quote,
  signal: AbortSignal,
): Promise<'placed' | 'declined' | 'released' | 'expired'> {
  checkAbort(signal);
  const ctx = Object.freeze(context(scope));
  const { store, inventory, credit, clock } = services;
  const terms = creditRequest(input);
  const quote = archiveQuote(accepted);
  const { digest, ...payload } = accepted;
  requireValid(
    quote.tenant === ctx.tenant &&
      quote.currency === terms.currency &&
      quote.totals.payable === terms.minor &&
      digest === terms.quoteDigest,
  );
  const wire = JSON.stringify(payload, (_, value: unknown) =>
    typeof value === 'bigint' ? String(value) : value,
  );
  requireValid((await quoteDigest(wire, signal)) === digest);
  const orderId = await creditRequestId(ctx, terms.account, terms.purchaseOrder, signal);
  const commitment = await commandDigest([ctx.tenant, orderId, terms], signal);
  const target = { kind: 'on_account_order', id: orderId };
  const creditKey = { kind: 'credit_request', id: orderId };
  const command = { ctx, key: id<'command'>('place'), expected: 0 };
  async function placed(): Promise<boolean> {
    const row = await store.load(ctx, target, signal);
    checkedVersion(row, target);
    if (!row) return false;
    if (row.value.commitment !== commitment) throw new IdempotencyConflictError();
    const limits = { items: wire.length };
    requireValid(
      row.value.orderId === orderId &&
        row.value.reservationId === orderId &&
        encodeCanonicalJson(row.value.terms) === encodeCanonicalJson(terms) &&
        encodeCanonicalJson(row.value.quote, limits) === encodeCanonicalJson(quote, limits),
    );
    const local = await store.load(ctx, creditKey, signal);
    checkedVersion(local, creditKey);
    requireValid(local && local.value.digest === commitment && local.value.placedOrder === orderId);
    return true;
  }
  if (await placed()) return 'placed';
  const hold = await inventory.load(ctx, orderId, signal);
  requireValid(hold && hold.checkoutId === orderId);
  verifyPurchaseStock(quote, hold);
  const deadline = Math.min(quote.expiresAt, hold.expiresAt);
  async function releaseHold(): Promise<void> {
    const current = await inventory.load(ctx, orderId, signal);
    if (current?.state !== 'held') return;
    if (clock.now() >= current.expiresAt) await inventory.expireOne(ctx, orderId, signal);
    else
      await inventory.settle(
        { ...command, key: id('release_po_hold'), expected: current.version },
        { kind: 'release', id: orderId, checkoutId: orderId },
        signal,
      );
  }
  try {
    if (clock.now() >= deadline || hold.state === 'expired') throw new CommerceError('expired');
    if (hold.state === 'released') {
      const record = await store.load(ctx, creditKey, signal);
      if (!record) return 'released';
      if (record.value.digest !== commitment) throw new IdempotencyConflictError();
      const decision = await cancelCredit(store, credit, ctx, orderId, signal);
      return decision.status === 'declined' ? 'declined' : 'released';
    }
    requireValid(hold.state === 'held');
    const allocation = await inventory.prepareSettlement(
      { ...command, expected: hold.version },
      { kind: 'allocate', id: orderId, checkoutId: orderId, orderId },
      signal,
      hold,
    );
    const reply = await requestCredit(store, credit, ctx, terms, signal);
    if (reply.status !== 'approved') {
      await releaseHold();
      return reply.status;
    }
    const record = await store.load(ctx, creditKey, signal);
    checkedVersion(record, creditKey);
    requireValid(record && record.value.digest === commitment);
    if (record.value.releaseStatus !== undefined) {
      await cancelCredit(store, credit, ctx, orderId, signal);
      await releaseHold();
      return 'released';
    }
    await runCommand(
      store,
      command,
      target,
      { commitment },
      async () => ({
        result: { commitment },
        change: mergeMutations(ctx, [
          allocation.change,
          writeEntity(
            ctx,
            creditKey,
            record.version,
            { ...record.value, placedOrder: orderId },
            'credit.applied',
            { orderId },
          ),
          {
            ...writeEntity(
              ctx,
              target,
              0,
              { orderId, terms, quote, commitment, reservationId: hold.id, state: 'placed' },
              'purchase_order.placed',
              { orderId },
            ),
            validUntil: deadline,
          },
        ]),
      }),
      (v) => {
        requireValid(v.commitment === commitment);
        return { commitment };
      },
      signal,
    );
    return 'placed';
  } catch (error) {
    if (await placed()) return 'placed';
    const expired =
      (error instanceof CommerceError && error.code === 'expired') || clock.now() >= deadline;
    if (!expired && !(error instanceof VersionConflictError)) throw error;
    const record = await store.load(ctx, creditKey, signal);
    checkedVersion(record, creditKey);
    if (!expired && record?.value.releaseStatus === undefined) throw error;
    if (record) {
      if (record.value.digest !== commitment) throw new IdempotencyConflictError();
      await cancelCredit(store, credit, ctx, orderId, signal);
    }
    await releaseHold();
    return expired ? 'expired' : 'released';
  }
}
