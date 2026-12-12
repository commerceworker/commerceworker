import { CapacityError } from './capacity-error.ts';
import { CommerceError } from './commerce-error.ts';
import { type Context, type Id, integer, isIdentifier } from './contracts.ts';

export function requireValid(condition: unknown): asserts condition {
  if (!condition) throw new CommerceError('invalid');
}
export function boundedList<T>(values: readonly T[], max: number): readonly T[] {
  requireValid(Array.isArray(values));
  if (values.length > integer(max)) throw new CapacityError();
  for (let i = 0; i < values.length; i++) requireValid(Object.hasOwn(values, i));
  return values;
}
/** Validates caller-supplied context. Malformed input throws `CommerceError('invalid')`. */
export function context(ctx: Context): Context {
  requireValid(ctx !== null && typeof ctx === 'object');
  return {
    tenant: identifier(ctx.tenant) as Id<'tenant'>,
    correlation: identifier(ctx.correlation) as Id<'correlation'>,
  };
}
export function uniqueIndex<T>(
  values: readonly T[],
  key: (v: T) => string,
  max: number,
): Map<string, T> {
  const result = new Map<string, T>();
  for (const value of boundedList(values, max)) {
    const k = identifier(key(value));
    requireValid(!result.has(k));
    result.set(k, value);
  }
  return result;
}

export function fields(
  value: unknown,
  allowed: readonly string[],
): asserts value is Record<string, unknown> {
  requireValid(
    value !== null &&
      typeof value === 'object' &&
      (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null),
  );
  // Own keys, including non-enumerable and symbol keys, so nothing bypasses the allowlist.
  for (const key of Reflect.ownKeys(value)) {
    const property = Object.getOwnPropertyDescriptor(value, key);
    requireValid(
      typeof key === 'string' && allowed.includes(key) && property && 'value' in property,
    );
  }
}
/** Validates an untrusted identifier. Throws `CommerceError('invalid')`, never TypeError. */
export function identifier(value: unknown): string {
  requireValid(isIdentifier(value));
  return value;
}
export function natural(value: unknown, min = 0, max: number = Number.MAX_SAFE_INTEGER): number {
  requireValid(
    typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max,
  );
  return value;
}
