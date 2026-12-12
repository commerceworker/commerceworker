import {
  boundedList,
  CapacityError,
  CommerceError,
  fields,
  identifier,
  natural,
  requireValid,
} from '@commerceworker/util';
import { currencyRevision, currencyTables, exponents } from './currencies.ts';
import { CurrencyMismatchError } from './currency-mismatch-error.ts';

export { currencyRevision } from './currencies.ts';
export type Currency = string & { readonly __brand: 'currency' };
export interface Money {
  readonly currency: Currency;
  readonly minor: bigint;
}
export interface WireMoney {
  readonly currency: string;
  readonly minor: string;
}
export type Rounding = 'halfEven' | 'halfAwayFromZero' | 'floor' | 'ceil' | 'towardZero';
export interface WeightedShare {
  readonly id: string;
  readonly weight: bigint;
}
export interface LineAmount {
  readonly id: string;
  readonly amount: Money;
}
export interface MoneyLimits {
  readonly digits?: number;
  readonly rateDigits?: number;
  readonly maxShares?: number;
}

const limitKeys = ['digits', 'rateDigits', 'maxShares'] as const;
/** Reads one limit from caller-supplied limits. A malformed value is `CommerceError('invalid')`. */
function limit(
  limits: MoneyLimits | undefined,
  key: (typeof limitKeys)[number],
  fallback: number,
  max: number,
): number {
  if (limits === undefined) return fallback;
  fields(limits, limitKeys);
  const value = limits[key];
  return value === undefined ? fallback : natural(value, 1, max);
}
function digitsOf(limits: MoneyLimits | undefined): number {
  return limit(limits, 'digits', 24, 1024);
}
function rateDigitsOf(limits: MoneyLimits | undefined): number {
  return limit(limits, 'rateDigits', 18, 1024);
}
function bound(n: unknown, digits: number): bigint {
  requireValid(typeof n === 'bigint');
  const limit = 10n ** BigInt(digits);
  if (n <= -limit || n >= limit) throw new CapacityError();
  return n;
}
/** Reads an in-memory amount once. Anything but an object is `CommerceError('invalid')`. */
function read(value: Money): { currency: unknown; minor: unknown } {
  requireValid(value !== null && typeof value === 'object');
  return { currency: value.currency, minor: value.minor };
}
/** Any known currency, including fund codes, so stored amounts stay readable. */
export function currency(code: string): Currency {
  if (
    typeof code !== 'string' ||
    !Object.values(currencyTables).some((tables) =>
      tables.some((table) => Object.hasOwn(table, code)),
    )
  )
    throw new CommerceError('currency');
  return code as Currency;
}
/** A sales currency for new business: fund, settlement and accounting codes are refused. */
export function saleCurrency(code: string): Currency {
  if (typeof code !== 'string' || !Object.hasOwn(exponents, code))
    throw new CommerceError('currency');
  return code as Currency;
}
export function minorDigits(code: Currency, revision: string = currencyRevision): number {
  if (
    typeof code === 'string' &&
    typeof revision === 'string' &&
    Object.hasOwn(currencyTables, revision)
  ) {
    for (const table of currencyTables[revision]!)
      if (Object.hasOwn(table, code)) return table[code]!;
  }
  throw new CommerceError('currency');
}
export function money(minor: bigint, code: Currency, limits?: MoneyLimits): Money {
  return { currency: currency(code), minor: bound(minor, digitsOf(limits)) };
}
export function parseMoney(decimal: string, code: Currency, limits?: MoneyLimits): Money {
  const scale = minorDigits(code);
  const digits = digitsOf(limits);
  if (
    typeof decimal !== 'string' ||
    decimal.length > digits + scale + 2 ||
    !/^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(decimal)
  )
    throw new CommerceError('invalid');
  const [whole, frac = ''] = decimal.split('.');
  if (frac.length > scale) throw new CommerceError('invalid');
  return money(BigInt(whole + frac.padEnd(scale, '0')), code, limits);
}
export function encodeMoney(value: Money, limits?: MoneyLimits): WireMoney {
  const { currency: code, minor } = read(value);
  const m = money(minor as bigint, code as Currency, limits);
  return { currency: m.currency, minor: String(m.minor) };
}
/** Decodes a wire amount. Only a plain object with exactly `currency` and `minor` is accepted. */
export function decodeMoney(value: unknown, limits?: MoneyLimits): Money {
  fields(value, ['currency', 'minor']);
  const digits = digitsOf(limits);
  const { currency: code, minor } = value;
  if (
    typeof code !== 'string' ||
    typeof minor !== 'string' ||
    minor.length > digits + 1 ||
    !/^(0|-?[1-9][0-9]*)$/.test(minor)
  )
    throw new CommerceError('invalid');
  return money(BigInt(minor), currency(code), limits);
}
export function add(a: Money, b: Money, limits?: MoneyLimits): Money {
  const left = read(a);
  const right = read(b);
  const code = left.currency as Currency;
  if (code !== right.currency) throw new CurrencyMismatchError();
  return money(
    money(left.minor as bigint, code, limits).minor +
      money(right.minor as bigint, code, limits).minor,
    code,
    limits,
  );
}
export function roundRatio(n: bigint, d: bigint, mode: Rounding, limits?: MoneyLimits): bigint {
  bound(n, digitsOf(limits) + rateDigitsOf(limits));
  bound(d, rateDigitsOf(limits));
  if (d <= 0n) throw new CommerceError('invalid');
  const q = n / d,
    r = n % d,
    sign = n < 0n ? -1n : 1n,
    twice = r * sign * 2n;
  switch (mode) {
    case 'floor':
      return r < 0n ? q - 1n : q;
    case 'ceil':
      return r > 0n ? q + 1n : q;
    case 'towardZero':
      return q;
    case 'halfAwayFromZero':
      return twice >= d ? q + sign : q;
    case 'halfEven':
      return twice > d || (twice === d && q % 2n !== 0n) ? q + sign : q;
    default:
      throw new CommerceError('invalid');
  }
}
export function allocate(
  total: Money,
  shares: readonly WeightedShare[],
  limits?: MoneyLimits,
): readonly LineAmount[] {
  const amount = read(total);
  const { minor, currency: code } = money(
    amount.minor as bigint,
    amount.currency as Currency,
    limits,
  );
  const digits = digitsOf(limits);
  const count = boundedList(shares, limit(limits, 'maxShares', 100, 100000)).length;
  const weights = new Map<string, bigint>();
  let basis = 0n;
  for (let i = 0; i < count; i++) {
    const share: unknown = shares[i];
    requireValid(share !== null && typeof share === 'object');
    const key = identifier((share as WeightedShare).id);
    const weight = bound((share as WeightedShare).weight, digits);
    if (weights.has(key) || weight < 0n) throw new CommerceError('invalid');
    weights.set(key, weight);
    basis += weight;
  }
  if (!basis && minor) throw new CommerceError('invalid');
  const absolute = minor < 0n ? -minor : minor;
  let remainder = absolute;
  const rows = Array.from(weights, ([key, weight]) => {
    const product = weight * absolute;
    const amount = basis ? product / basis : 0n;
    remainder -= amount;
    return { id: key, amount, remainder: basis ? product % basis : 0n };
  });
  const ranked = [...rows].sort((a, b) =>
    a.remainder > b.remainder ? -1 : a.remainder < b.remainder ? 1 : a.id < b.id ? -1 : 1,
  );
  for (let i = 0; i < Number(remainder); i++) ranked[i]!.amount++;
  return rows.map((row) => ({
    id: row.id,
    amount: { currency: code, minor: minor < 0n ? -row.amount : row.amount },
  }));
}

export { CurrencyMismatchError } from './currency-mismatch-error.ts';

export function nonnegative(value: Money, expected: Currency): Money {
  const amount = read(value);
  const code = currency(expected);
  if (amount.currency !== code) throw new CurrencyMismatchError();
  const result = money(amount.minor as bigint, code);
  if (result.minor < 0n) throw new CommerceError('invalid');
  return result;
}
