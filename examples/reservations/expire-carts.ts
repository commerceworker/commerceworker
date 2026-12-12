import type { CartService, ExpiryFailure } from '@commerceworker/cart';
import { type Context, integer } from '@commerceworker/util';

export interface ExpiryRun {
  /** Cursor to save for the tenant, or null when the queue is drained. */
  readonly next: string | null;
  /** Carts that failed in this run. Each was deferred and will be retried by a later sweep. */
  readonly failures: readonly ExpiryFailure[];
}

export async function expireCarts(
  carts: CartService,
  ctx: Context,
  after: string | null,
  signal: AbortSignal,
  options: { readonly pageSize?: number; readonly maxPages?: number } = {},
): Promise<ExpiryRun> {
  const pageSize = integer(options.pageSize ?? 50);
  const maxPages = integer(options.maxPages ?? 4);
  let cursor = after;
  const failures: ExpiryFailure[] = [];
  for (let page = 0; page < maxPages; page++) {
    const result = await carts.expire(ctx, cursor, pageSize, signal);
    failures.push(...result.failures);
    cursor = result.next;
    if (cursor === null) break;
  }
  return { next: cursor, failures };
}
