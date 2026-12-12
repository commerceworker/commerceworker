import {
  type CommerceStore,
  checkedVersion,
  mergeMutations,
  runCommand,
  writeEntity,
} from '@commerce-primitives/events';
import type { InventoryService } from '@commerce-primitives/inventory';
import {
  type Context,
  checkAbort,
  context,
  id,
  identifier,
  requireValid,
} from '@commerce-primitives/util';
import type { CreditAuthority } from './purchase-credit.ts';
import { verifyPurchaseStock } from './purchase-stock.ts';

export async function cancelOnAccount(
  services: Readonly<{
    store: CommerceStore;
    inventory: InventoryService;
    credit: Pick<CreditAuthority, 'release'>;
  }>,
  scope: Context,
  orderId: string,
  signal: AbortSignal,
): Promise<void> {
  checkAbort(signal);
  const ctx = Object.freeze(context(scope));
  const { store, inventory, credit } = services;
  const target = { kind: 'on_account_order', id: identifier(orderId) };
  const creditKey = { kind: 'credit_request', id: orderId };
  const queue = 'purchase_order_cancellation';
  const order = await store.load(ctx, target, signal);
  checkedVersion(order, target);
  requireValid(order && order.value.orderId === orderId && order.value.reservationId === orderId);
  const commitment = order.value.commitment;
  requireValid(typeof commitment === 'string' && /^[0-9a-f]{64}$/.test(commitment));
  if (order.value.state === 'cancelled') return;
  const local = await store.load(ctx, creditKey, signal);
  checkedVersion(local, creditKey);
  requireValid(
    local &&
      local.value.digest === commitment &&
      local.value.placedOrder === orderId &&
      local.value.releaseStatus === undefined,
  );

  let pending = order;
  if (order.value.state === undefined || order.value.state === 'placed') {
    const command = { ctx, key: id<'command'>('start_cancellation'), expected: order.version };
    await runCommand(
      store,
      command,
      target,
      { commitment },
      async (active) => {
        const allocation = await inventory.load(ctx, orderId, active);
        requireValid(
          allocation &&
            allocation.checkoutId === orderId &&
            allocation.orderId === orderId &&
            allocation.state === 'allocated' &&
            allocation.slices.every((slice) => slice.consumed === 0),
        );
        verifyPurchaseStock(order.value.quote, allocation);
        const stock = await inventory.prepareSettlement(
          { ...command, expected: allocation.version },
          { kind: 'release', id: orderId, checkoutId: orderId, orderId },
          active,
          allocation,
        );
        const change = writeEntity(
          ctx,
          target,
          order.version,
          { ...order.value, state: 'cancelling' },
          'purchase_order.cancellation_requested',
          { orderId },
        );
        return {
          result: { commitment },
          change: mergeMutations(ctx, [
            stock.change,
            {
              ...change,
              guards: [...change.guards, { key: creditKey, expected: local.version }],
              due: [{ queue, key: target, dueAt: 0 }],
            },
          ]),
        };
      },
      readResult,
      signal,
    );
    const latest = await store.load(ctx, target, signal);
    checkedVersion(latest, target);
    requireValid(latest && latest.value.commitment === commitment);
    if (latest.value.state === 'cancelled') return;
    pending = latest;
  }
  requireValid(pending.value.state === 'cancelling');
  const released = await inventory.load(ctx, orderId, signal);
  requireValid(
    released &&
      released.state === 'released' &&
      released.checkoutId === orderId &&
      released.orderId === orderId &&
      released.slices.every((slice) => slice.released === slice.quantity),
  );
  verifyPurchaseStock(pending.value.quote, released);
  const reply = await credit.release(ctx, orderId, commitment, signal);
  requireValid(reply.digest === commitment && reply.status === 'released');
  await runCommand(
    store,
    { ctx, key: id('finish_cancellation'), expected: pending.version },
    target,
    { commitment },
    async () => ({
      result: { commitment },
      change: {
        ...writeEntity(
          ctx,
          target,
          pending.version,
          { ...pending.value, state: 'cancelled' },
          'purchase_order.cancelled',
          { orderId },
        ),
        guards: [
          { key: target, expected: pending.version },
          { key: { kind: 'reservation', id: orderId }, expected: released.version },
        ],
        due: [{ queue, key: target, dueAt: null }],
      },
    }),
    readResult,
    signal,
  );

  function readResult(result: Readonly<Record<string, unknown>>): { commitment: string } {
    requireValid(typeof result.commitment === 'string' && result.commitment === commitment);
    return { commitment: result.commitment };
  }
}
