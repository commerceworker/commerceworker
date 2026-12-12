import type { DatabaseSync } from 'node:sqlite';
import { commandDigest, IdempotencyConflictError } from '@commerceworker/events';
import { type Context, checkAbort, context, identifier, requireValid } from '@commerceworker/util';
import {
  type CreditAuthority,
  type CreditDecision,
  type CreditRequest,
  creditRequest,
  creditRequestId,
} from '../post-purchase/purchase-credit.ts';
import { sqliteGuarded, sqliteTransaction } from './sqlite-errors.ts';

export class SqliteCreditAuthority implements CreditAuthority {
  #db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.#db = db;
    sqliteGuarded(() =>
      db.exec(`CREATE TABLE IF NOT EXISTS credit_accounts (
      tenant TEXT NOT NULL, account TEXT NOT NULL, currency TEXT NOT NULL, net_days INTEGER NOT NULL, available TEXT NOT NULL,
      PRIMARY KEY (tenant,account)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS credit_decisions (
      tenant TEXT NOT NULL, request_id TEXT NOT NULL, digest TEXT NOT NULL, account TEXT NOT NULL,
      currency TEXT NOT NULL, minor TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('approved','declined','released')),
      PRIMARY KEY (tenant,request_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS credit_cancellations (
      tenant TEXT NOT NULL, request_id TEXT NOT NULL, digest TEXT NOT NULL,
      PRIMARY KEY (tenant,request_id)
    ) STRICT`),
    );
  }
  #decision(ctx: Context, requestId: string): CreditDecision | null {
    const row = this.#db
      .prepare('SELECT digest,status FROM credit_decisions WHERE tenant=? AND request_id=?')
      .get(ctx.tenant, identifier(requestId));
    if (!row) {
      const cancelled = this.#db
        .prepare('SELECT digest FROM credit_cancellations WHERE tenant=? AND request_id=?')
        .get(ctx.tenant, requestId);
      if (!cancelled) return null;
      requireValid(typeof cancelled.digest === 'string');
      return { digest: cancelled.digest, status: 'released' };
    }
    requireValid(
      typeof row.digest === 'string' &&
        (row.status === 'approved' || row.status === 'declined' || row.status === 'released'),
    );
    return { digest: row.digest, status: row.status };
  }
  async lookup(
    scope: Context,
    requestId: string,
    signal: AbortSignal,
  ): Promise<CreditDecision | null> {
    checkAbort(signal);
    const ctx = context(scope);
    return sqliteGuarded(() => this.#decision(ctx, requestId));
  }
  #transaction<T>(action: () => T): T {
    return sqliteTransaction(this.#db, action);
  }
  #available(ctx: Context, account: string, currency: string, netDays?: number): bigint {
    const row = this.#db
      .prepare(
        'SELECT currency,net_days,available FROM credit_accounts WHERE tenant=? AND account=?',
      )
      .get(ctx.tenant, account);
    requireValid(
      row &&
        row.currency === currency &&
        (netDays === undefined || row.net_days === netDays) &&
        typeof row.available === 'string' &&
        /^(0|[1-9][0-9]{0,23})$/.test(row.available),
    );
    return BigInt(row.available);
  }
  #setAvailable(ctx: Context, account: string, available: bigint): void {
    requireValid(available >= 0n && available < 10n ** 24n);
    this.#db
      .prepare('UPDATE credit_accounts SET available=? WHERE tenant=? AND account=?')
      .run(String(available), ctx.tenant, account);
  }
  async reserve(
    scope: Context,
    requestId: string,
    input: CreditRequest,
    signal: AbortSignal,
  ): Promise<CreditDecision> {
    checkAbort(signal);
    const ctx = context(scope);
    const request = creditRequest(input);
    requireValid(
      requestId === (await creditRequestId(ctx, request.account, request.purchaseOrder, signal)),
    );
    const digest = await commandDigest([ctx.tenant, requestId, request], signal);
    checkAbort(signal);
    return this.#transaction(() => {
      const prior = this.#decision(ctx, requestId);
      if (prior) {
        if (digest !== prior.digest) throw new IdempotencyConflictError();
        return prior;
      }
      const available = this.#available(ctx, request.account, request.currency, request.netDays);
      const amount = BigInt(request.minor);
      const status = available >= amount ? 'approved' : 'declined';
      if (status === 'approved') this.#setAvailable(ctx, request.account, available - amount);
      this.#db
        .prepare('INSERT INTO credit_decisions VALUES (?,?,?,?,?,?,?)')
        .run(
          ctx.tenant,
          requestId,
          digest,
          request.account,
          request.currency,
          request.minor,
          status,
        );
      return { digest, status };
    });
  }
  async release(
    scope: Context,
    requestId: string,
    digest: string,
    signal: AbortSignal,
  ): Promise<CreditDecision> {
    checkAbort(signal);
    const ctx = context(scope);
    requireValid(typeof requestId === 'string' && typeof digest === 'string');
    return this.#transaction(() => {
      const prior = this.#decision(ctx, requestId);
      if (!prior) {
        requireValid(/^[0-9a-f]{64}$/.test(requestId) && /^[0-9a-f]{64}$/.test(digest));
        this.#db
          .prepare('INSERT INTO credit_cancellations VALUES (?,?,?)')
          .run(ctx.tenant, requestId, digest);
        return { digest, status: 'released' };
      }
      if (prior.digest !== digest) throw new IdempotencyConflictError();
      if (prior.status !== 'approved') return prior;
      const row = this.#db
        .prepare(
          'SELECT account,currency,minor FROM credit_decisions WHERE tenant=? AND request_id=?',
        )
        .get(ctx.tenant, requestId);
      requireValid(
        row &&
          typeof row.account === 'string' &&
          typeof row.currency === 'string' &&
          typeof row.minor === 'string' &&
          /^[1-9][0-9]{0,23}$/.test(row.minor),
      );
      this.#setAvailable(
        ctx,
        row.account,
        this.#available(ctx, row.account, row.currency) + BigInt(row.minor),
      );
      this.#db
        .prepare("UPDATE credit_decisions SET status='released' WHERE tenant=? AND request_id=?")
        .run(ctx.tenant, requestId);
      return { digest, status: 'released' };
    });
  }
}
