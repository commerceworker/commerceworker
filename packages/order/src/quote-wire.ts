import { type Quote, quoteDigest } from '@commerceworker/pricing';
import {
  CapacityError,
  CommerceError,
  checkAbort,
  integer,
  requireValid,
} from '@commerceworker/util';
import { orderReadCeilings } from './limits.ts';
import { type ArchivedQuote, archiveQuote } from './snapshot.ts';

const MAX_DEPTH = 12;
const MINOR = /^(0|[1-9][0-9]{0,23})$/;

/**
 * Encodes an engine quote for storage, preserving its JSON member order and decimal minor units.
 * Only finite safe integers, strings, booleans, null, bounded non-negative bigints, dense arrays
 * and plain objects are accepted. The returned wire always hashes to the engine's digest: a quote
 * whose digest does not match its encoded payload is refused here, so no caller can skip the check.
 */
export async function encodeQuotePayload(
  quote: Quote,
  maxBytes: number,
  signal: AbortSignal,
): Promise<{ wire: string; digest: string }> {
  checkAbort(signal);
  requireValid(quote !== null && typeof quote === 'object');
  const digest = Object.getOwnPropertyDescriptor(quote, 'digest')?.value;
  requireValid(typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest));
  const chunks: string[] = [];
  const encoder = new TextEncoder();
  let remaining = integer(maxBytes);
  function append(token: string): void {
    remaining -= encoder.encode(token).length;
    if (remaining < 0) throw new CapacityError();
    chunks.push(token);
  }
  function string(value: string): void {
    if (value.length + 2 > remaining) throw new CapacityError();
    append(JSON.stringify(value));
  }
  function visit(value: unknown, depth: number): void {
    if (depth > MAX_DEPTH) throw new CapacityError();
    if (typeof value === 'string') {
      string(value);
      return;
    }
    if (typeof value === 'bigint') {
      requireValid(value >= 0n && value < 10n ** 24n);
      string(String(value));
      return;
    }
    if (value === null || typeof value === 'boolean' || Number.isSafeInteger(value)) {
      append(JSON.stringify(value));
      return;
    }
    requireValid(value && typeof value === 'object');
    if (Array.isArray(value)) {
      if (value.length > remaining) throw new CapacityError();
      append('[');
      for (let i = 0; i < value.length; i++) {
        if (i) append(',');
        const item = Object.getOwnPropertyDescriptor(value, i);
        requireValid(item && 'value' in item);
        visit(item.value, depth + 1);
      }
      append(']');
      return;
    }
    requireValid(
      Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null,
    );
    append('{');
    let first = true;
    for (const key in value) {
      if (depth === 0 && key === 'digest') continue;
      const field = Object.getOwnPropertyDescriptor(value, key);
      requireValid(field && 'value' in field);
      if (!first) append(',');
      first = false;
      string(key);
      append(':');
      visit(field.value, depth + 1);
    }
    append('}');
  }
  visit(quote, 0);
  const wire = chunks.join('');
  requireValid((await quoteDigest(wire, signal, maxBytes)) === digest);
  return { wire, digest };
}

/** Decodes a stored wire whose digest the caller has already matched. Corrupt data is `invalid`. */
export function decodeQuotePayload(wire: string, maxBytes = 1048576): Record<string, unknown> {
  requireValid(
    typeof wire === 'string' &&
      wire.length <= integer(maxBytes) &&
      new TextEncoder().encode(wire).length <= maxBytes,
  );
  let payload: unknown;
  try {
    payload = JSON.parse(wire, (name, v: unknown) => {
      if (name !== 'minor') return v;
      requireValid(typeof v === 'string' && MINOR.test(v));
      return BigInt(v);
    });
  } catch (error) {
    if (error instanceof CommerceError) throw error;
    throw new CommerceError('invalid', { cause: error });
  }
  requireValid(payload !== null && typeof payload === 'object' && !Array.isArray(payload));
  return payload as Record<string, unknown>;
}

/** Decodes the wire and validates its version, line allocations and monetary totals. */
export function readQuotePayload(
  wire: string,
  digest: string,
  maxBytes: number,
  maxLines: number = orderReadCeilings.lines,
  maxAllocations: number = orderReadCeilings.allocations,
): { quote: Quote; archive: ArchivedQuote } {
  const payload = decodeQuotePayload(wire, maxBytes);
  requireValid(!Object.hasOwn(payload, 'digest'));
  const quote = { ...payload, digest } as Quote;
  try {
    return { quote, archive: archiveQuote(quote, maxLines, maxAllocations) };
  } catch (error) {
    if (error instanceof CommerceError) throw error;
    throw new CommerceError('invalid', { cause: error });
  }
}
