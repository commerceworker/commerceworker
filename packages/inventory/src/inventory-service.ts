import {
  type Command,
  type CommerceStore,
  checkedCommand,
  checkedVersion,
  type DueBackoff,
  type DueFailure,
  deferDue,
  type EntityKey,
  type Mutation,
  mergeMutations,
  type Page,
  type Prepared,
  runCommand,
  TimedStore,
  VersionConflictError,
  writeEntity,
} from '@commerceworker/events';
import {
  boundedList,
  CapacityError,
  type Clock,
  type Context,
  checkAbort,
  context,
  fields,
  id,
  identifier,
  integer,
  natural,
  requireValid,
  safeDiagnostic,
} from '@commerceworker/util';

import { InsufficientStockError } from './insufficient-stock-error.ts';
import { InventoryBusyError } from './inventory-busy-error.ts';
import {
  decideSettlement,
  decodeReservation,
  type HoldRequest,
  holdRequest,
  type Reservation,
  type ReservationSlice,
  reservationReadLimits,
  type Settlement,
  settlement,
  verifyReservationHold,
} from './reservation.ts';
import {
  availableStock,
  decodeStock,
  readStock,
  type StockLevel,
  type StockRef,
  stockAdjustment,
  stockKey,
  stockRef,
} from './stock.ts';

export interface InventoryLimits {
  readonly storeTimeoutMs?: number;
  readonly timeoutMs?: number;
  readonly maxConcurrent?: number;
  /** Hold lifetime. Default 15 minutes, at most 30 days. */
  readonly ttlMs?: number;
  /** Input lines per hold or dispatch. Default 100, at most 250. */
  readonly maxLines?: number;
  /** Quantity per line. Default 9,999, at most 1,000,000. */
  readonly maxQuantity?: number;
  /** Distinct stock keys per commit. Default 100, at most 500; maxLines + maxKeys <= 511. */
  readonly maxKeys?: number;
  /** Held slices per stock key when admitting a hold. Default 500, at most 600. */
  readonly maxLiveSlices?: number;
  /** Largest expiry page. Default 100, at most 1,000. */
  readonly maxSweep?: number;
  /** Consecutive failed expiry attempts before a reservation leaves the queue. Default 8. */
  readonly maxExpiryFailures?: number;
  /** First retry delay after a failed expiry attempt; doubles per failure. Default 60,000 ms. */
  readonly expiryBackoffMs?: number;
}
/** A page of expired reservation IDs plus the reservations this page could not expire. */
/** One reservation an expiry sweep could not process. */
export type ExpiryFailure = DueFailure;
export interface ReservationExpiryPage extends Page<string> {
  readonly failures: readonly ExpiryFailure[];
}
/*
 * Ceiling assumptions, matching the in-memory store defaults:
 * - One atomic unit holds at most 512 facts and 512 guarded records. A hold or settlement writes
 *   one reservation fact, at most one fact per slice and one write and fact per stock key, so
 *   maxLines + maxKeys must not exceed 511.
 * - A snapshot holds at most 128 KiB. A stored slice with 128-byte line, SKU and location IDs
 *   encodes to about 480 bytes, so 250 slices fit. A stock hold entry with a 128-byte
 *   reservation ID encodes to about 212 bytes, so 600 held slices per stock key fit.
 */
const limitKeys = [
  'storeTimeoutMs',
  'timeoutMs',
  'maxConcurrent',
  'ttlMs',
  'maxLines',
  'maxQuantity',
  'maxKeys',
  'maxLiveSlices',
  'maxSweep',
  'maxExpiryFailures',
  'expiryBackoffMs',
];
type Group = StockRef & { lines: ReservationSlice[] };
function groups(slices: readonly ReservationSlice[], maxKeys: number): Group[] {
  const grouped = new Map<string, Group>();
  for (const s of slices) {
    const k = `${s.location}/${s.sku}`;
    let g = grouped.get(k);
    if (!g) {
      if (grouped.size >= maxKeys) throw new CapacityError();
      g = { sku: s.sku, location: s.location, lines: [] };
      grouped.set(k, g);
    }
    g.lines.push(s);
  }
  return [...grouped.values()];
}
function reservationKey(value: string): EntityKey {
  return { kind: 'reservation', id: identifier(value) };
}
function verifyReservation(expected: Reservation, current: Reservation): void {
  requireValid(
    expected.checkoutId === current.checkoutId &&
      expected.orderId === current.orderId &&
      expected.expiresAt === current.expiresAt &&
      expected.state === current.state &&
      expected.slices.length === current.slices.length,
  );
  const slices = new Map(
    expected.slices.map((slice) => [`${slice.lineId}/${slice.location}`, slice]),
  );
  for (const slice of current.slices) {
    const prior = slices.get(`${slice.lineId}/${slice.location}`);
    requireValid(
      prior &&
        prior.sku === slice.sku &&
        prior.quantity === slice.quantity &&
        prior.consumed === slice.consumed &&
        prior.released === slice.released,
    );
  }
}
function verifySettlement(result: Reservation, action: Settlement): void {
  switch (action.kind) {
    case 'allocate':
      requireValid(
        result.state === 'allocated' &&
          result.checkoutId === action.checkoutId &&
          result.orderId === action.orderId &&
          result.slices.every((slice) => slice.consumed === 0),
      );
      break;
    case 'expire':
      requireValid(result.state === 'expired');
      break;
    case 'release':
      requireValid(
        result.checkoutId === action.checkoutId &&
          result.orderId === (action.orderId ?? null) &&
          (result.state === 'released' || result.state === 'expired') &&
          (result.orderId !== null || result.slices.every((slice) => slice.consumed === 0)),
      );
      break;
    case 'dispatch': {
      requireValid(
        result.orderId === action.orderId &&
          (result.state === 'allocated' || result.state === 'consumed') &&
          (result.state === 'consumed') ===
            result.slices.every((slice) => slice.consumed === slice.quantity) &&
          (action.lines.length === 0) === (result.slices.length === 0),
      );
      const consumed = new Map(
        result.slices.map((slice) => [`${slice.lineId}/${slice.location}`, slice.consumed]),
      );
      for (const line of action.lines)
        requireValid((consumed.get(`${line.lineId}/${line.location}`) ?? 0) >= line.quantity);
      break;
    }
  }
}
export class InventoryService {
  #store: TimedStore;
  #clock: Clock;
  #ttl: number;
  #lines: number;
  #qty: number;
  #keys: number;
  #live: number;
  #sweep: number;
  #backoff: DueBackoff;
  constructor(store: CommerceStore, clock: Clock, limits: InventoryLimits = {}) {
    if (
      typeof store?.load !== 'function' ||
      typeof store.receipt !== 'function' ||
      typeof store.commit !== 'function' ||
      typeof store.due !== 'function' ||
      typeof clock?.now !== 'function' ||
      limits === null ||
      typeof limits !== 'object'
    )
      throw new TypeError('Invalid inventory dependency');
    for (const key of Object.keys(limits))
      if (!limitKeys.includes(key)) throw new RangeError('Unknown inventory limit');
    this.#store = new TimedStore(
      store,
      clock,
      limits.storeTimeoutMs,
      limits.maxConcurrent,
      limits.timeoutMs,
    );
    this.#clock = clock;
    this.#ttl = integer(limits.ttlMs ?? 900000, 1, 2_592_000_000);
    this.#lines = integer(limits.maxLines ?? 100, 1, 250);
    this.#qty = integer(limits.maxQuantity ?? 9999, 1, reservationReadLimits.maxQuantity);
    this.#keys = integer(limits.maxKeys ?? 100, 1, 500);
    if (this.#lines + this.#keys > 511)
      throw new RangeError('maxLines plus maxKeys exceeds one atomic commit');
    this.#live = integer(limits.maxLiveSlices ?? 500, 1, 600);
    this.#sweep = integer(limits.maxSweep ?? 100, 1, 1000);
    this.#backoff = {
      maxFailures: integer(limits.maxExpiryFailures ?? 8, 1, 100),
      backoffMs: integer(limits.expiryBackoffMs ?? 60_000, 1, 86_400_000),
    };
  }
  /** The configured limit on input lines per hold or dispatch (`maxLines`). */
  get maxLines(): number {
    return this.#lines;
  }
  async #stock(
    ctx: Context,
    ref: StockRef,
    signal: AbortSignal,
  ): Promise<{ key: EntityKey; stock: StockLevel | null }> {
    const key = await stockKey(ref, signal);
    return {
      key,
      stock: readStock(await this.#store.load(ctx, key, signal), key, ctx, ref),
    };
  }
  async level(ctx: Context, ref: StockRef, signal: AbortSignal): Promise<StockLevel | null> {
    return (await this.#stock(context(ctx), stockRef(ref), signal)).stock;
  }
  async adjust(
    input: Command,
    ref: StockRef,
    delta: number,
    signal: AbortSignal,
  ): Promise<StockLevel> {
    fields(ref, ['sku', 'location']);
    const c = checkedCommand(input),
      location = stockRef(ref);
    requireValid(Number.isSafeInteger(delta) && delta !== 0);
    return this.#store.withinDeadline(async (active) => {
      const key = await stockKey(location, active);
      return runCommand(
        this.#store,
        c,
        key,
        { kind: 'adjust', delta, ...location },
        async (s) => {
          const row = await this.#store.load(c.ctx, key, s);
          checkedVersion(row, key, c.expected);
          return stockAdjustment(c.ctx, key, readStock(row, key, c.ctx, location), location, delta);
        },
        (result) => {
          const stock = decodeStock(result);
          requireValid(
            stock.tenant === c.ctx.tenant &&
              stock.sku === location.sku &&
              stock.location === location.location &&
              stock.version === c.expected + 1,
          );
          const previousOnHand = natural(stock.onHand - delta, stock.held + stock.allocated);
          if (c.expected === 0) requireValid(previousOnHand === 0);
          return stock;
        },
        active,
      );
    }, signal);
  }
  #decode(value: unknown, ctx: Context, key: EntityKey, version: number): Reservation {
    const r = decodeReservation(value);
    requireValid(r.id === key.id && r.tenant === ctx.tenant && r.version === version);
    return r;
  }
  async load(
    input: Context,
    reservationId: string,
    signal: AbortSignal,
  ): Promise<Reservation | null> {
    const ctx = context(input),
      key = reservationKey(reservationId),
      row = await this.#store.load(ctx, key, signal);
    if (!row) return null;
    checkedVersion(row, key);
    return this.#decode(row.value, ctx, key, row.version);
  }
  async reserve(input: Command, request: HoldRequest, signal: AbortSignal): Promise<Reservation> {
    const c = checkedCommand(input),
      r = holdRequest(request, this.#lines, this.#qty),
      key = reservationKey(r.id);
    return this.#store.withinDeadline(async (active) => {
      return runCommand(
        this.#store,
        c,
        key,
        { kind: 'reserve', ...r },
        (s) => this.prepareReserve(c, r, s),
        (v) => {
          requireValid(c.expected === 0);
          return verifyReservationHold(c.ctx.tenant, r, v, this.#lines, this.#qty);
        },
        active,
      );
    }, signal);
  }
  async prepareReserve(
    input: Command,
    request: HoldRequest,
    signal: AbortSignal,
  ): Promise<Prepared<Reservation>> {
    const c = checkedCommand(input),
      r = holdRequest(request, this.#lines, this.#qty),
      key = reservationKey(r.id);
    return this.#store.withinDeadline(async (active) => {
      requireValid(c.expected === 0);
      checkedVersion(await this.#store.load(c.ctx, key, active), key, 0);
      const at = natural(this.#clock.now()),
        expiresAt = natural(at + this.#ttl);
      const slices = r.lines.flatMap((l) =>
        l.kind === 'physical'
          ? [
              {
                lineId: l.lineId,
                quantity: l.quantity,
                sku: l.sku,
                location: l.location,
                consumed: 0,
                released: 0,
              },
            ]
          : [],
      );
      const result: Reservation = {
        id: r.id,
        tenant: c.ctx.tenant,
        checkoutId: r.checkoutId,
        orderId: null,
        version: 1,
        expiresAt,
        state: 'held',
        slices,
      };
      const parts: Mutation[] = [];
      const short = new Set<string>();
      let validUntil = expiresAt;
      for (const g of groups(slices, this.#keys)) {
        const { key: stockKey, stock } = await this.#stock(c.ctx, g, active);
        const quantity = g.lines.reduce((n, l) => natural(n + l.quantity), 0);
        let count = g.lines.length;
        for (const h of stock?.holds ?? []) {
          if (h.expiresAt <= at) throw new InventoryBusyError(h.reservationId);
          validUntil = Math.min(validUntil, h.expiresAt);
          count += h.slices;
        }
        if (!stock || quantity > availableStock(stock)) {
          for (const l of g.lines) short.add(l.lineId);
          continue;
        }
        if (count > this.#live) throw new CapacityError();
        const value = {
          ...stock,
          version: natural(stock.version + 1),
          held: stock.held + quantity,
          holds: [
            ...stock.holds,
            { reservationId: r.id, quantity, slices: g.lines.length, expiresAt },
          ],
        };
        parts.push(
          writeEntity(c.ctx, stockKey, stock.version, value, 'stock.held', {
            reservationId: r.id,
            quantity,
          }),
        );
      }
      if (short.size) throw new InsufficientStockError([...short]);
      const reservation = writeEntity(c.ctx, key, 0, result, 'reservation.held', {
        checkoutId: r.checkoutId,
        expiresAt,
      });
      parts.push({
        ...reservation,
        facts: [
          ...reservation.facts,
          ...slices.map((slice) => ({
            key,
            schemaVersion: 1,
            type: 'reservation.line_held',
            payload: { ...slice },
          })),
        ],
        due: [{ queue: 'hold_expiry', key, dueAt: expiresAt }],
        validUntil,
      });
      return { result, change: mergeMutations(c.ctx, parts) };
    }, signal);
  }
  async settle(input: Command, action: Settlement, signal: AbortSignal): Promise<Reservation> {
    const c = checkedCommand(input),
      a = settlement(action, this.#lines, this.#qty),
      key = reservationKey(a.id);
    return this.#store.withinDeadline(async (active) => {
      return runCommand(
        this.#store,
        c,
        key,
        a,
        (s) => this.prepareSettlement(c, a, s),
        (v) => {
          const result = this.#decode(v, c.ctx, key, c.expected + 1);
          verifySettlement(result, a);
          return result;
        },
        active,
        a.kind === 'expire' ? 'reservation_expiry' : 'reservation',
      );
    }, signal);
  }
  async prepareSettlement(
    input: Command,
    action: Settlement,
    signal: AbortSignal,
    expectedReservation?: Reservation,
  ): Promise<Prepared<Reservation>> {
    const c = checkedCommand(input),
      a = settlement(action, this.#lines, this.#qty),
      key = reservationKey(a.id);
    const expected =
      expectedReservation === undefined
        ? undefined
        : this.#decode(expectedReservation, c.ctx, key, c.expected);
    return this.#store.withinDeadline(async (active) => {
      const row = await this.#store.load(c.ctx, key, active);
      checkedVersion(row, key, c.expected);
      requireValid(row);
      const before = this.#decode(row.value, c.ctx, key, row.version);
      if (expected) verifyReservation(expected, before);
      const at = natural(this.#clock.now()),
        result = decideSettlement(before, a, at, this.#lines, this.#qty);
      const previous = new Map(before.slices.map((s) => [`${s.lineId}/${s.location}`, s]));
      const parts: Mutation[] = [];
      for (const g of groups(result.slices, this.#keys)) {
        let consumed = 0,
          released = 0,
          quantity = 0;
        for (const l of g.lines) {
          const old = previous.get(`${l.lineId}/${l.location}`)!;
          consumed += l.consumed - old.consumed;
          released += l.released - old.released;
          quantity += l.quantity;
        }
        if (before.state === 'allocated' && !consumed && !released) continue;
        const { key: stockKey, stock } = await this.#stock(c.ctx, g, active);
        requireValid(stock);
        const held = before.state === 'held' ? quantity : 0;
        if (held) {
          const h = stock.holds.find((h) => h.reservationId === before.id);
          requireValid(
            h &&
              h.quantity === held &&
              h.slices === g.lines.length &&
              h.expiresAt === before.expiresAt,
          );
        }
        const allocated = natural(
          stock.allocated +
            (a.kind === 'allocate' ? quantity : 0) -
            consumed -
            (before.state === 'allocated' ? released : 0),
        );
        const value = {
          ...stock,
          version: natural(stock.version + 1),
          onHand: natural(stock.onHand - consumed),
          held: natural(stock.held - held),
          allocated,
          holds: held ? stock.holds.filter((h) => h.reservationId !== before.id) : stock.holds,
        };
        parts.push(
          writeEntity(c.ctx, stockKey, stock.version, value, `stock.${a.kind}`, {
            reservationId: before.id,
            heldDelta: -held,
            allocatedDelta: allocated - stock.allocated,
            consumed,
          }),
        );
      }
      const validity =
        before.state === 'held'
          ? result.state === 'expired'
            ? { validFrom: before.expiresAt }
            : { validUntil: before.expiresAt }
          : {};
      const reservation = writeEntity(
        c.ctx,
        key,
        c.expected,
        result,
        `reservation.${result.state}`,
        {
          checkoutId: result.checkoutId,
          orderId: result.orderId,
          action: a.kind,
        },
      );
      const facts = [...reservation.facts];
      for (const line of result.slices) {
        const old = previous.get(`${line.lineId}/${line.location}`)!;
        if (line.consumed !== old.consumed || line.released !== old.released)
          facts.push({
            key,
            schemaVersion: 1,
            type: 'reservation.line_settled',
            payload: {
              lineId: line.lineId,
              location: line.location,
              sku: line.sku,
              consumed: line.consumed - old.consumed,
              released: line.released - old.released,
            },
          });
      }
      parts.push({
        ...reservation,
        facts,
        ...validity,
        due: before.state === 'held' ? [{ queue: 'hold_expiry', key, dueAt: null }] : [],
      });
      return { result, change: mergeMutations(c.ctx, parts) };
    }, signal);
  }
  async expireOne(input: Context, reservationId: string, signal: AbortSignal): Promise<boolean> {
    const ctx = context(input);
    return this.#store.withinDeadline(async (active) => {
      let reservation = await this.load(ctx, reservationId, active);
      for (let attempt = 0; ; attempt++) {
        if (reservation?.state !== 'held' || reservation.expiresAt > this.#clock.now())
          return false;
        try {
          await this.settle(
            { ctx, key: id('expire'), expected: reservation.version },
            { kind: 'expire', id: reservationId },
            active,
          );
          return true;
        } catch (error) {
          if (!(error instanceof VersionConflictError)) throw error;
          reservation = await this.load(ctx, reservationId, active);
          if (reservation?.state !== 'held') return false;
          if (attempt >= 1) throw error;
        }
      }
    }, signal);
  }
  /**
   * Expires one page of due holds. A reservation that fails is reported in `failures`, its due
   * entry moves later, and the page still advances. After `maxExpiryFailures` consecutive failures
   * it leaves the queue and a parked `reservation_expiry_failure` record remains for
   * reconciliation. Cancellation stops the page and rejects.
   */
  async expire(
    input: Context,
    after: string | null,
    limit: number,
    signal: AbortSignal,
  ): Promise<ReservationExpiryPage> {
    checkAbort(signal);
    const ctx = context(input);
    natural(limit, 1, this.#sweep);
    return this.#store.withinDeadline(async (active) => {
      const page = await this.#store.due(ctx, { queue: 'hold_expiry', after, limit }, active);
      checkAbort(active);
      const items: string[] = [];
      const failures: DueFailure[] = [];
      for (const key of boundedList(page.items, limit)) {
        requireValid(key?.kind === 'reservation');
        const reservationId = identifier(key.id);
        try {
          if (await this.expireOne(ctx, reservationId, active)) items.push(reservationId);
        } catch (error) {
          checkAbort(active);
          const { code } = safeDiagnostic(error);
          if (code === 'aborted') throw error;
          failures.push({ id: reservationId, code });
          try {
            await deferDue(
              this.#store,
              ctx,
              reservationKey(reservationId),
              'hold_expiry',
              code,
              natural(this.#clock.now()),
              this.#backoff,
              (value) => {
                const state = (value as { state?: unknown } | null)?.state;
                return (
                  state === 'allocated' ||
                  state === 'released' ||
                  state === 'consumed' ||
                  state === 'expired'
                );
              },
              active,
            );
          } catch (deferral) {
            // The failure is already reported; a lost deferral is retried on the next sweep.
            checkAbort(active);
            if (safeDiagnostic(deferral).code === 'aborted') throw deferral;
          }
        }
      }
      return { items, failures, next: page.next };
    }, signal);
  }
  close(signal?: AbortSignal): Promise<void> {
    return this.#store.close(signal);
  }
  [Symbol.asyncDispose](): Promise<void> {
    return this.#store.close();
  }
}
