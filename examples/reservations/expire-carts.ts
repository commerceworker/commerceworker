import type { CartService } from '@commerce-primitives/cart';
import { type Context, integer } from '@commerce-primitives/util';

export async function expireCarts(
  carts: CartService,
  ctx: Context,
  after: string | null,
  signal: AbortSignal,
  options: { readonly pageSize?: number; readonly maxPages?: number } = {},
): Promise<string | null> {
  const pageSize = integer(options.pageSize ?? 50);
  const maxPages = integer(options.maxPages ?? 4);
  let cursor = after;
  for (let page = 0; page < maxPages; page++) {
    const result = await carts.expire(ctx, cursor, pageSize, signal);
    cursor = result.next;
    if (cursor === null) break;
  }
  return cursor;
}
