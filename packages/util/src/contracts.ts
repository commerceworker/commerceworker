export type Id<K extends string> = string & { readonly __brand: K };
export function id<K extends string>(value: string): Id<K> {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value))
    throw new TypeError('Invalid identifier');
  return value as Id<K>;
}
export interface Context {
  readonly tenant: Id<'tenant'>;
  readonly correlation: Id<'correlation'>;
}
export interface Clock {
  now(): number;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}
export interface Operation<I, O> {
  run(input: I, signal: AbortSignal): Promise<O>;
}
export type Outcome = 'ok' | 'failed';
export interface SafeSpan {
  readonly outcome: Outcome;
}
export interface TraceSink {
  record(event: SafeSpan): void;
}
export function integer(value: number, min = 1, max: number = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw new RangeError('Integer outside limits');
  return value;
}
