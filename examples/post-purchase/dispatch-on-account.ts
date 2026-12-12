import {
  type CommerceStore,
  checkedVersion,
  commandDigest,
  IdempotencyConflictError,
  type JsonObject,
  mergeMutations,
  runCommand,
  writeEntity,
} from '@commerce-primitives/events';
import type { DispatchSlice, InventoryService } from '@commerce-primitives/inventory';
import {
  boundedList,
  type Context,
  context,
  fields,
  id,
  identifier,
  natural,
  requireValid,
} from '@commerce-primitives/util';
import type { CreditAuthority } from './purchase-credit.ts';
import { verifyPurchaseStock } from './purchase-stock.ts';

export function purchaseShipmentId(
  orderId: unknown,
  fulfillmentId: unknown,
  signal: AbortSignal,
): Promise<string> {
  return commandDigest([identifier(orderId), identifier(fulfillmentId)], signal);
}

export function physicalShipmentLines(input: unknown): readonly DispatchSlice[] {
  requireValid(Array.isArray(input));
  const lines = boundedList(input, 100).map((value: unknown) => {
    fields(value, ['lineId', 'location', 'quantity']);
    return {
      lineId: identifier(value.lineId),
      location: identifier(value.location),
      quantity: natural(value.quantity, 1),
    };
  });
  requireValid(
    lines.length > 0 &&
      new Set(lines.map((l) => JSON.stringify([l.lineId, l.location]))).size === lines.length,
  );
  return lines;
}

export async function verifiedShipmentLines(
  value: JsonObject,
  orderId: string,
  fulfillmentId: string,
  signal: AbortSignal,
): Promise<readonly DispatchSlice[]> {
  requireValid(value.orderId === orderId && value.fulfillmentId === fulfillmentId);
  const lines = physicalShipmentLines(value.lines);
  requireValid(value.digest === (await commandDigest({ orderId, fulfillmentId, lines }, signal)));
  return lines;
}

export async function dispatchOnAccount(
  services: Readonly<{
    store: CommerceStore;
    inventory: InventoryService;
    credit: Pick<CreditAuthority, 'lookup'>;
  }>,
  scope: Context,
  orderId: string,
  fulfillmentId: string,
  input: readonly DispatchSlice[],
  signal: AbortSignal,
): Promise<void> {
  const ctx = Object.freeze(context(scope));
  const { store, inventory, credit } = services;
  const lines = physicalShipmentLines(input);
  const shipment = { orderId, fulfillmentId, lines };
  const target = {
    kind: 'purchase_order_shipment',
    id: await purchaseShipmentId(orderId, fulfillmentId, signal),
  };
  const digest = await commandDigest(shipment, signal);
  const orderKey = { kind: 'on_account_order', id: orderId };
  const existing = await store.load(ctx, target, signal);
  checkedVersion(existing, target);
  if (existing) {
    await verifiedShipmentLines(existing.value, orderId, fulfillmentId, signal);
    if (existing.value.digest !== digest) throw new IdempotencyConflictError();
    const order = await store.load(ctx, orderKey, signal);
    checkedVersion(order, orderKey);
    const commitment = existing.value.commitment;
    requireValid(
      order &&
        order.value.orderId === orderId &&
        typeof commitment === 'string' &&
        /^[0-9a-f]{64}$/.test(commitment) &&
        commitment === order.value.commitment,
    );
    return;
  }
  const command = { ctx, key: id<'command'>('dispatch'), expected: 0 };
  await runCommand(
    store,
    command,
    target,
    { digest },
    async (active) => {
      const creditKey = { kind: 'credit_request', id: orderId };
      const order = await store.load(ctx, orderKey, active);
      checkedVersion(order, orderKey);
      requireValid(
        order &&
          order.value.orderId === orderId &&
          order.value.reservationId === orderId &&
          (order.value.state === undefined || order.value.state === 'placed'),
      );
      const local = await store.load(ctx, creditKey, active);
      checkedVersion(local, creditKey);
      const commitment = order.value.commitment;
      requireValid(
        typeof commitment === 'string' &&
          /^[0-9a-f]{64}$/.test(commitment) &&
          local &&
          local.value.digest === commitment &&
          local.value.placedOrder === orderId &&
          local.value.releaseStatus === undefined,
      );
      const approval = await credit.lookup(ctx, orderId, active);
      requireValid(approval?.status === 'approved' && approval.digest === commitment);
      const reservation = await inventory.load(ctx, orderId, active);
      requireValid(
        reservation && reservation.orderId === orderId && reservation.checkoutId === orderId,
      );
      verifyPurchaseStock(order.value.quote, reservation);
      const stock = await inventory.prepareSettlement(
        { ...command, expected: reservation.version },
        { kind: 'dispatch', id: orderId, orderId, lines },
        active,
        reservation,
      );
      const notice = { ...shipment, commitment };
      return {
        result: { digest },
        change: mergeMutations(ctx, [
          stock.change,
          {
            ...writeEntity(
              ctx,
              target,
              0,
              { ...notice, digest },
              'purchase_order.dispatched',
              notice,
            ),
            guards: [
              { key: target, expected: 0 },
              { key: orderKey, expected: order.version },
              { key: creditKey, expected: local.version },
            ],
          },
        ]),
      };
    },
    (result) => {
      requireValid(result.digest === digest);
      return { digest };
    },
    signal,
  );
}
