import type { EventReader } from '@commerce-primitives/events';
import type { Order, OrderService } from '@commerce-primitives/order';
import {
  type Context,
  checkAbort,
  context,
  identifier,
  integer,
  requireValid,
} from '@commerce-primitives/util';

import { physicalShipmentLines, purchaseShipmentId } from './dispatch-on-account.ts';

export interface DispatchNotice {
  readonly creditCommitment?: string;
  readonly tenant: Context['tenant'];
  readonly orderId: string;
  readonly fulfillmentId: string;
  readonly lines: Order['fulfillments'][number]['lines'];
}

export interface ShipmentReceiver {
  recordDispatch(notice: DispatchNotice, signal: AbortSignal): Promise<void>;
}

export class DispatchExport {
  #events: EventReader;
  #orders: Pick<OrderService, 'load'>;
  #receiver: ShipmentReceiver;
  #pageSize: number;

  constructor(
    events: EventReader,
    orders: Pick<OrderService, 'load'>,
    receiver: ShipmentReceiver,
    pageSize = 50,
  ) {
    if (
      typeof events?.read !== 'function' ||
      typeof orders?.load !== 'function' ||
      typeof receiver?.recordDispatch !== 'function'
    )
      throw new TypeError('Invalid dispatch export dependency');
    this.#events = events;
    this.#orders = orders;
    this.#receiver = receiver;
    this.#pageSize = integer(pageSize);
  }

  async forwardPage(
    input: Context,
    after: string | null,
    signal: AbortSignal,
  ): Promise<string | null> {
    checkAbort(signal);
    const ctx = Object.freeze(context(input));
    const page = await this.#events.read(ctx, after, this.#pageSize, signal);
    requireValid(page.items.length <= this.#pageSize);
    for (const event of page.items) {
      checkAbort(signal);
      requireValid(event.tenant === ctx.tenant);
      if (event.type === 'purchase_order.dispatched') {
        const { commitment, lines } = event.payload;
        const orderId = identifier(event.payload.orderId);
        const fulfillmentId = identifier(event.payload.fulfillmentId);
        requireValid(
          event.schemaVersion === 1 &&
            event.key.kind === 'purchase_order_shipment' &&
            event.key.id === (await purchaseShipmentId(orderId, fulfillmentId, signal)) &&
            typeof commitment === 'string' &&
            /^[0-9a-f]{64}$/.test(commitment),
        );
        await this.#receiver.recordDispatch(
          {
            tenant: ctx.tenant,
            orderId,
            fulfillmentId,
            creditCommitment: commitment,
            lines: physicalShipmentLines(lines),
          },
          signal,
        );
        continue;
      }
      if (event.type !== 'order.dispatch') continue;
      requireValid(event.schemaVersion === 1 && event.key.kind === 'order');
      const orderId = identifier(event.key.id);
      const fulfillmentId = identifier(event.payload.fulfillmentId);
      const order = await this.#orders.load(ctx, orderId, signal);
      requireValid(
        order &&
          order.tenant === ctx.tenant &&
          order.id === orderId &&
          order.version >= event.version,
      );
      const shipment = order.fulfillments.find((f) => f.id === fulfillmentId);
      requireValid(shipment && (shipment.state === 'dispatched' || shipment.state === 'delivered'));
      await this.#receiver.recordDispatch(
        { tenant: ctx.tenant, orderId, fulfillmentId, lines: shipment.lines },
        signal,
      );
    }
    checkAbort(signal);
    return page.checkpoint;
  }
}
