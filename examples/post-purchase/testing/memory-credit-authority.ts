import { commandDigest, IdempotencyConflictError } from '@commerceworker/events';
import { decodeMoney } from '@commerceworker/money';
import {
  CapacityError,
  CommerceError,
  type Context,
  checkAbort,
  context,
  identifier,
  integer,
  natural,
  requireValid,
} from '@commerceworker/util';
import {
  type CreditAuthority,
  type CreditDecision,
  type CreditRequest,
  creditRequest,
  creditRequestId,
} from '../purchase-credit.ts';

/** A bounded fixture for one tenant credit account. */
export class MemoryCreditAuthority implements CreditAuthority {
  #tenant: string;
  #account: string;
  #currency: string;
  #netDays: number;
  #available: bigint;
  #limit: number;
  #closed = false;
  #rows = new Map<string, { decision: CreditDecision; minor: bigint }>();
  constructor(
    tenant: string,
    account: string,
    currency: string,
    available: string,
    netDays: number,
    limit = 1000,
  ) {
    this.#tenant = identifier(tenant);
    this.#account = identifier(account);
    const amount = decodeMoney({ currency, minor: available });
    this.#currency = amount.currency;
    this.#available = amount.minor;
    requireValid(this.#available >= 0n);
    this.#netDays = natural(netDays, 1, 365);
    this.#limit = integer(limit);
  }
  #check(s: AbortSignal): void {
    checkAbort(s);
    if (this.#closed) throw new CommerceError('closed');
  }
  async lookup(scope: Context, id: string, s: AbortSignal): Promise<CreditDecision | null> {
    this.#check(s);
    const { tenant } = context(scope);
    identifier(id);
    const row = tenant === this.#tenant ? this.#rows.get(id) : undefined;
    return row ? { ...row.decision } : null;
  }
  #save(
    id: string,
    digest: string,
    status: CreditDecision['status'],
    minor: bigint,
  ): CreditDecision {
    if (!this.#rows.has(id) && this.#rows.size >= this.#limit) throw new CapacityError();
    const decision = { digest, status };
    this.#rows.set(id, { decision, minor });
    return { ...decision };
  }
  async reserve(
    scope: Context,
    id: string,
    input: CreditRequest,
    s: AbortSignal,
  ): Promise<CreditDecision> {
    this.#check(s);
    const ctx = context(scope),
      t = creditRequest(input);
    requireValid(id === (await creditRequestId(ctx, t.account, t.purchaseOrder, s)));
    const digest = await commandDigest([ctx.tenant, id, t], s);
    this.#check(s);
    requireValid(
      ctx.tenant === this.#tenant &&
        t.account === this.#account &&
        t.currency === this.#currency &&
        t.netDays === this.#netDays,
    );
    const prior = this.#rows.get(id);
    if (prior) {
      if (prior.decision.digest !== digest) throw new IdempotencyConflictError();
      return { ...prior.decision };
    }
    const minor = BigInt(t.minor),
      approved = this.#available >= minor;
    const result = this.#save(id, digest, approved ? 'approved' : 'declined', minor);
    if (approved) this.#available -= minor;
    return result;
  }
  async release(
    scope: Context,
    id: string,
    digest: string,
    s: AbortSignal,
  ): Promise<CreditDecision> {
    this.#check(s);
    requireValid(
      context(scope).tenant === this.#tenant &&
        /^[a-f0-9]{64}$/.test(id) &&
        /^[a-f0-9]{64}$/.test(digest),
    );
    const prior = this.#rows.get(id);
    if (prior && prior.decision.digest !== digest) throw new IdempotencyConflictError();
    if (prior && prior.decision.status !== 'approved') return { ...prior.decision };
    const result = this.#save(id, digest, 'released', 0n);
    this.#available += prior?.minor ?? 0n;
    return result;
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
