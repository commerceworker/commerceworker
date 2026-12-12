import { type CommerceStore, checkedVersion, type TimedStore } from '@commerceworker/events';
import {
  type Clock,
  type Context,
  checkAbort,
  context,
  identifier,
  requireValid,
} from '@commerceworker/util';
import { decodeStoredOrder, type Order } from './order.ts';
import { knownOptions, recordKey, type StoreTiming, timedStore } from './records.ts';
import { type ArchivedQuote, archiveDigest, readArchivedQuote } from './snapshot.ts';

export type OrderHistoryOptions = StoreTiming &
  Readonly<{
    store: CommerceStore;
    clock: Clock;
  }>;

/** Reads stored orders and their archived quotes against fixed read ceilings. */
export class OrderHistory {
  #store: TimedStore;
  #owned: boolean;
  constructor(options: OrderHistoryOptions) {
    knownOptions(options, ['store', 'clock', 'timeoutMs', 'storeTimeoutMs', 'concurrency']);
    const { store, clock } = options;
    if (typeof clock?.now !== 'function' || typeof store?.load !== 'function')
      throw new TypeError('Invalid order history dependency');
    const timed = timedStore(store, clock, options);
    this.#store = timed.store;
    this.#owned = timed.owned;
  }
  async load(input: Context, orderId: string, signal: AbortSignal): Promise<Order | null> {
    checkAbort(signal);
    const ctx = context(input),
      target = recordKey('order', orderId);
    return this.#store.withinDeadline(async (s) => {
      const row = await this.#store.load(ctx, target, s);
      checkedVersion(row, target);
      if (!row) return null;
      return decodeStoredOrder(ctx.tenant, target.id, row.version, row.value);
    }, signal);
  }
  /** The archived quote of an order, or null when the order does not exist in this tenant. */
  async history(
    input: Context,
    orderId: string,
    signal: AbortSignal,
  ): Promise<ArchivedQuote | null> {
    checkAbort(signal);
    const ctx = context(input);
    return this.#store.withinDeadline(async (s) => {
      const order = await this.load(ctx, orderId, s);
      return order ? this.archivedQuote(ctx, order, s) : null;
    }, signal);
  }
  /** Reads and decodes the archived quote of a loaded order, then verifies the order's digest. */
  async archivedQuote(input: Context, order: Order, signal: AbortSignal): Promise<ArchivedQuote> {
    checkAbort(signal);
    const ctx = context(input);
    requireValid(order !== null && typeof order === 'object');
    const orderId = identifier(order.id),
      expected = order.quoteHash,
      target = recordKey('order_quote', orderId);
    return this.#store.withinDeadline(async (s) => {
      const row = await this.#store.load(ctx, target, s);
      checkedVersion(row, target, 1);
      requireValid(row);
      const quote = readArchivedQuote(row.value);
      requireValid(quote.tenant === ctx.tenant && (await archiveDigest(quote, s)) === expected);
      return quote;
    }, signal);
  }
  async close(signal?: AbortSignal): Promise<void> {
    if (this.#owned) await this.#store.close(signal);
  }
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}
