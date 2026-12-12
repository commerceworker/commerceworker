import type { DatabaseSync } from 'node:sqlite';
import {
  encodeCanonicalJson,
  IdempotencyConflictError,
  VersionConflictError,
} from '@commerce-primitives/events';
import { type Context, checkAbort, context, requireValid } from '@commerce-primitives/util';
import type {
  DispatchExport,
  DispatchNotice,
  ShipmentReceiver,
} from '../post-purchase/dispatch-export.ts';

export class SqliteShipmentReceiver implements ShipmentReceiver {
  #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    db.exec(`CREATE TABLE IF NOT EXISTS invoice_shipments (
      tenant TEXT NOT NULL, order_id TEXT NOT NULL, fulfillment_id TEXT NOT NULL,
      lines TEXT NOT NULL, PRIMARY KEY (tenant, order_id, fulfillment_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS po_invoice_shipments (
      tenant TEXT NOT NULL, order_id TEXT NOT NULL, fulfillment_id TEXT NOT NULL,
      payload TEXT NOT NULL, PRIMARY KEY (tenant, order_id, fulfillment_id)
    ) STRICT`);
  }

  async recordDispatch(notice: DispatchNotice, signal: AbortSignal): Promise<void> {
    checkAbort(signal);
    const identity = [notice.tenant, notice.orderId, notice.fulfillmentId] as const;
    const onAccount = notice.creditCommitment !== undefined;
    const table = onAccount ? 'po_invoice_shipments' : 'invoice_shipments';
    const column = onAccount ? 'payload' : 'lines';
    const payload = encodeCanonicalJson(
      onAccount ? { creditCommitment: notice.creditCommitment, lines: notice.lines } : notice.lines,
    );
    const inserted = this.#db
      .prepare(`INSERT INTO ${table} VALUES (?, ?, ?, ?)
      ON CONFLICT (tenant, order_id, fulfillment_id) DO NOTHING`)
      .run(...identity, payload);
    if (inserted.changes === 0) {
      const prior = this.#db
        .prepare(`SELECT ${column} AS payload FROM ${table}
        WHERE tenant = ? AND order_id = ? AND fulfillment_id = ?`)
        .get(...identity);
      if (prior?.payload !== payload) throw new IdempotencyConflictError();
    }
  }
}

export async function exportDispatchPage(
  progress: DatabaseSync,
  worker: Pick<DispatchExport, 'forwardPage'>,
  input: Context,
  signal: AbortSignal,
): Promise<string | null> {
  checkAbort(signal);
  const ctx = Object.freeze(context(input));
  progress.exec(`CREATE TABLE IF NOT EXISTS dispatch_export_progress (
    tenant TEXT PRIMARY KEY, checkpoint TEXT NOT NULL
  ) STRICT`);
  const previous =
    progress
      .prepare('SELECT checkpoint FROM dispatch_export_progress WHERE tenant = ?')
      .get(ctx.tenant)?.checkpoint ?? null;
  requireValid(previous === null || typeof previous === 'string');
  const next = await worker.forwardPage(ctx, previous, signal);
  checkAbort(signal);
  if (next === previous) return previous;
  requireValid(typeof next === 'string');
  const saved =
    previous === null
      ? progress
          .prepare(
            'INSERT INTO dispatch_export_progress VALUES (?, ?) ON CONFLICT (tenant) DO NOTHING',
          )
          .run(ctx.tenant, next)
      : progress
          .prepare(
            'UPDATE dispatch_export_progress SET checkpoint = ? WHERE tenant = ? AND checkpoint = ?',
          )
          .run(next, ctx.tenant, previous);
  if (saved.changes === 0) throw new VersionConflictError();
  return next;
}
