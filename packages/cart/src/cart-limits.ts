import { integer } from '@commerceworker/util';

export interface CartLimits {
  readonly maxLines?: number;
  readonly maxQuantity?: number;
  readonly maxEdits?: number;
  readonly ttlMs?: number;
}

/**
 * Fixed ceilings for decoding stored carts. They are never lowered by configuration, so a cart
 * admitted under an earlier, larger limit stays readable after the limits are reduced.
 */
export const cartReadLimits: Readonly<{ maxLines: number; maxQuantity: number }> = Object.freeze({
  maxLines: 1000,
  maxQuantity: 1_000_000,
});

/*
 * Configuration ceilings. Assumptions, matching the in-memory store defaults:
 * - One atomic unit holds at most 512 facts. An edit writes one cart fact plus at most one line
 *   fact per edit, so maxEdits <= 500 keeps an edit at 501 facts.
 * - A snapshot holds at most 128 KiB. A worst-case line (16-digit ID, 128-byte variant ID,
 *   7-digit quantity) encodes to about 190 bytes, so 500 lines stay under 96 KiB with room for
 *   the cart envelope.
 */
const ceilings = {
  maxLines: 500,
  maxEdits: 500,
  maxQuantity: cartReadLimits.maxQuantity,
  ttlMs: 31_536_000_000,
} as const;
const defaults = { maxLines: 100, maxEdits: 100, maxQuantity: 9999, ttlMs: 86_400_000 } as const;
const keys: readonly string[] = Object.keys(defaults);

/** Validates cart limits configuration. Throws TypeError or RangeError. */
export function checkedCartLimits(input: CartLimits = {}): Required<CartLimits> {
  if (input === null || typeof input !== 'object') throw new TypeError('Invalid cart limits');
  for (const key of Object.keys(input))
    if (!keys.includes(key)) throw new RangeError('Unknown cart limit');
  return {
    maxLines: integer(input.maxLines ?? defaults.maxLines, 1, ceilings.maxLines),
    maxEdits: integer(input.maxEdits ?? defaults.maxEdits, 1, ceilings.maxEdits),
    maxQuantity: integer(input.maxQuantity ?? defaults.maxQuantity, 1, ceilings.maxQuantity),
    ttlMs: integer(input.ttlMs ?? defaults.ttlMs, 1, ceilings.ttlMs),
  };
}
