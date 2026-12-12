import { CapacityError, CommerceError, checkAbort, integer } from '@commerceworker/util';
import type { Json } from './index.ts';

/** Keys that can reach or shadow prototypes when a decoded object is merged or spread. */
const forbidden: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Encodes JSON with sorted keys. Depth counts from `input`, which is depth 0. Throws
 * `CapacityError` past a limit and `CommerceError('invalid')` for non-JSON values or the keys
 * `__proto__`, `constructor` and `prototype`.
 */
export function canonical(
  input: unknown,
  maxBytes: number,
  maxItems: number,
  maxDepth: number,
): string {
  let remaining = maxBytes;
  const encoder = new TextEncoder();
  function take(s: string): string {
    remaining -= encoder.encode(s).length;
    if (remaining < 0) throw new CapacityError();
    return s;
  }
  function visit(value: unknown, depth: number): string {
    if (--maxItems < 0 || depth > maxDepth) throw new CapacityError();
    if (
      value === null ||
      typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isSafeInteger(value))
    )
      return take(JSON.stringify(value));
    if (typeof value === 'string') {
      if (value.length > remaining) throw new CapacityError();
      return take(JSON.stringify(value));
    }
    if (!value || typeof value !== 'object') throw new CommerceError('invalid');
    if (Array.isArray(value)) {
      if (value.length > maxItems) throw new CapacityError();
      take('[]');
      const parts: string[] = [];
      for (let i = 0; i < value.length; i++) {
        const item = Object.getOwnPropertyDescriptor(value, i);
        if (!item || !('value' in item)) throw new CommerceError('invalid');
        if (parts.length) take(',');
        parts.push(visit(item.value, depth + 1));
      }
      return `[${parts.join(',')}]`;
    }
    if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
      throw new CommerceError('invalid');
    const keys: string[] = [];
    for (const key in value) {
      if (keys.length >= maxItems || key.length > remaining) throw new CapacityError();
      if (forbidden.has(key)) throw new CommerceError('invalid');
      keys.push(key);
    }
    keys.sort();
    take('{}');
    const parts = keys.map((key, i) => {
      const field = Object.getOwnPropertyDescriptor(value, key);
      if (!field || !('value' in field)) throw new CommerceError('invalid');
      if (i) take(',');
      return take(JSON.stringify(key)) + take(':') + visit(field.value, depth + 1);
    });
    return `{${parts.join(',')}}`;
  }
  return visit(input, 0);
}
/** Throws `CapacityError` when a decoded JSON value nests deeper than `max` below itself. */
export function checkDepth(value: unknown, max: number): void {
  const pending: [unknown, number][] = [[value, 0]];
  for (let next = pending.pop(); next; next = pending.pop()) {
    const [node, depth] = next;
    if (depth > max) throw new CapacityError();
    if (node !== null && typeof node === 'object')
      for (const child of Object.values(node)) pending.push([child, depth + 1]);
  }
}
export function encodeCanonicalJson(
  value: unknown,
  limits?: { readonly bytes?: number; readonly items?: number; readonly depth?: number },
): string {
  return canonical(
    value,
    integer(limits?.bytes ?? 1048576),
    integer(limits?.items ?? 2048),
    integer(limits?.depth ?? 12),
  );
}
export async function commandDigest(
  value: Json,
  signal: AbortSignal,
  limits?: { readonly bytes?: number; readonly items?: number; readonly depth?: number },
): Promise<string> {
  checkAbort(signal);
  const text = encodeCanonicalJson(value, limits);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  checkAbort(signal);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}
