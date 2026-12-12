import { integer } from '@commerceworker/util';

/** Admission limits for new orders. Stored records are read against `orderReadCeilings`. */
export type OrderLimits = Readonly<{
  /** Order lines per quote and per order. */
  lines: number;
  /** Fulfillment records per order. */
  fulfillments: number;
  /** Discount allocations, and separately tax allocations, per quote. */
  allocations: number;
  /** Stock slices per reservation. */
  slices: number;
  /** Canonical size of an archived quote admitted at placement, in bytes. */
  snapshotBytes: number;
}>;

/**
 * Fixed ceilings for decoding stored orders and archived quotes. They do not follow the configured
 * limits, so lowering a limit never makes history unreadable. Configured limits may not exceed them.
 */
export const orderReadCeilings: OrderLimits = Object.freeze({
  lines: 1000,
  fulfillments: 1000,
  allocations: 16384,
  slices: 100000,
  snapshotBytes: 4194304,
});

export const defaultOrderLimits: OrderLimits = Object.freeze({
  lines: 100,
  fulfillments: 100,
  allocations: 256,
  slices: 1000,
  snapshotBytes: 131072,
});

// Conservative sizes of one archived line and one discount plus one tax allocation, in canonical
// JSON bytes. The configured snapshot size must hold a quote at the configured counts.
const archiveBaseBytes = 1024;
const archiveLineBytes = 256;
const archiveAllocationBytes = 352;

export function archiveBytesFor(lines: number, allocations: number): number {
  return archiveBaseBytes + lines * archiveLineBytes + allocations * archiveAllocationBytes;
}

const limitKeys = Object.keys(defaultOrderLimits) as (keyof OrderLimits)[];

/** Validates configured limits. Throws `TypeError` or `RangeError`; for constructor options only. */
export function orderLimits(
  input: { readonly [K in keyof OrderLimits]?: number | undefined },
): OrderLimits {
  const limits = { ...defaultOrderLimits };
  for (const key of limitKeys) {
    const value = input[key];
    if (value !== undefined) limits[key] = integer(value, 1, orderReadCeilings[key]);
  }
  if (archiveBytesFor(limits.lines, limits.allocations) > limits.snapshotBytes)
    throw new RangeError(
      'Order snapshot limit cannot hold a quote at the line and allocation limits',
    );
  return Object.freeze(limits);
}
