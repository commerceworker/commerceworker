import type { DatabaseSync } from 'node:sqlite';
import {
  encodeCanonicalJson,
  IdempotencyConflictError,
  VersionConflictError,
} from '@commerceworker/events';
import {
  type Context,
  checkAbort,
  context,
  fields,
  identifier,
  requireValid,
} from '@commerceworker/util';
import type {
  DispatchExport,
  DispatchNotice,
  ShipmentReceiver,
} from '../post-purchase/dispatch-export.ts';
import { sqliteGuarded, sqliteTransaction } from './sqlite-errors.ts';

export class SqliteShipmentReceiver implements ShipmentReceiver {
  #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    sqliteGuarded(() =>
      db.exec(`CREATE TABLE IF NOT EXISTS invoice_shipments (
      tenant TEXT NOT NULL, order_id TEXT NOT NULL, fulfillment_id TEXT NOT NULL,
      lines TEXT NOT NULL, PRIMARY KEY (tenant, order_id, fulfillment_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS po_invoice_shipments (
      tenant TEXT NOT NULL, order_id TEXT NOT NULL, fulfillment_id TEXT NOT NULL,
      payload TEXT NOT NULL, PRIMARY KEY (tenant, order_id, fulfillment_id)
    ) STRICT`),
    );
  }

  async recordDispatch(notice: DispatchNotice, signal: AbortSignal): Promise<void> {
    checkAbort(signal);
    fields(notice, ['creditCommitment', 'tenant', 'orderId', 'fulfillmentId', 'lines']);
    const { creditCommitment, lines } = notice;
    const identity = [
      identifier(notice.tenant),
      identifier(notice.orderId),
      identifier(notice.fulfillmentId),
    ] as const;
    const onAccount = creditCommitment !== undefined;
    requireValid(!onAccount || typeof creditCommitment === 'string');
    const table = onAccount ? 'po_invoice_shipments' : 'invoice_shipments';
    const column = onAccount ? 'payload' : 'lines';
    const payload = encodeCanonicalJson(onAccount ? { creditCommitment, lines } : lines);
    sqliteTransaction(this.#db, () => {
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
    });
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
  const previous = sqliteGuarded(() => {
    progress.exec(`CREATE TABLE IF NOT EXISTS dispatch_export_progress (
      tenant TEXT PRIMARY KEY, checkpoint TEXT NOT NULL
    ) STRICT`);
    return (
      progress
        .prepare('SELECT checkpoint FROM dispatch_export_progress WHERE tenant = ?')
        .get(ctx.tenant)?.checkpoint ?? null
    );
  });
  requireValid(previous === null || typeof previous === 'string');
  const next = await worker.forwardPage(ctx, previous, signal);
  checkAbort(signal);
  if (next === previous) return previous;
  requireValid(typeof next === 'string');
  const saved = sqliteGuarded(() =>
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
          .run(next, ctx.tenant, previous),
  );
  if (saved.changes === 0) throw new VersionConflictError();
  return next;
}
