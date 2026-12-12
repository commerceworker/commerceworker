import { CapacityError } from './capacity-error.ts';
import { CommerceError } from './commerce-error.ts';
import { type Context, id, integer } from './contracts.ts';

export function requireValid(condition: unknown): asserts condition {
  if (!condition) throw new CommerceError('invalid');
}
export function boundedList<T>(values: readonly T[], max: number): readonly T[] {
  requireValid(Array.isArray(values));
  if (values.length > integer(max)) throw new CapacityError();
  for (let i = 0; i < values.length; i++) requireValid(Object.hasOwn(values, i));
  return values;
}
export function context(ctx: Context): Context {
  return { tenant: id(ctx.tenant), correlation: id(ctx.correlation) };
}
export function uniqueIndex<T>(
  values: readonly T[],
  key: (v: T) => string,
  max: number,
): Map<string, T> {
  const result = new Map<string, T>();
  for (const value of boundedList(values, max)) {
    const k = id(key(value));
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
  for (const key in value) {
    const property = Object.getOwnPropertyDescriptor(value, key);
    requireValid(allowed.includes(key) && property && 'value' in property);
  }
}
export function identifier(value: unknown): string {
  requireValid(typeof value === 'string');
  return id(value);
}
export function natural(value: unknown, min = 0, max: number = Number.MAX_SAFE_INTEGER): number {
  requireValid(
    typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max,
  );
  return value;
}
