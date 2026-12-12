import { commandDigest, IdempotencyConflictError } from '@commerceworker/events';
import { CapacityError, CommerceError, checkAbort, integer } from '@commerceworker/util';
import type { DispatchNotice, ShipmentReceiver } from '../dispatch-export.ts';
import { checkedNotice } from '../shipment-notice.ts';
export class MemoryShipmentReceiver implements ShipmentReceiver {
  #rows = new Map<string, string>();
  #limit: number;
  #closed = false;
  constructor(limit = 1000) {
    this.#limit = integer(limit);
  }
  async recordDispatch(input: DispatchNotice, s: AbortSignal): Promise<void> {
    checkAbort(s);
    const notice = checkedNotice(input);
    const key = JSON.stringify([
      notice.tenant,
      notice.orderId,
      notice.fulfillmentId,
      notice.creditCommitment !== undefined,
    ]);
    const digest = await commandDigest({ ...notice }, s, { items: 5000 });
    if (this.#closed) throw new CommerceError('closed');
    const prior = this.#rows.get(key);
    if (prior !== undefined) {
      if (prior !== digest) throw new IdempotencyConflictError();
      return;
    }
    if (this.#rows.size >= this.#limit) throw new CapacityError();
    this.#rows.set(key, digest);
  }
  async close(s?: AbortSignal): Promise<void> {
    this.#closed = true;
    this.#rows.clear();
    if (s) checkAbort(s);
  }
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}
