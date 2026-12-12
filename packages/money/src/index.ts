import { boundedList, CapacityError, CommerceError, id, integer } from '@commerce-primitives/util';
import { exponents } from './currencies.ts';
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

function bound(n: bigint, digits: number): bigint {
  const limit = 10n ** BigInt(integer(digits, 1, 1024));
  if (typeof n !== 'bigint' || n <= -limit || n >= limit) throw new CapacityError();
  return n;
}
export function currency(code: string): Currency {
  if (typeof code !== 'string' || !Object.hasOwn(exponents, code))
    throw new CommerceError('currency');
  return code as Currency;
}
export function minorDigits(code: Currency): number {
  return exponents[currency(code)]!;
}
export function money(minor: bigint, code: Currency, limits?: MoneyLimits): Money {
  return { currency: currency(code), minor: bound(minor, limits?.digits ?? 24) };
}
export function parseMoney(decimal: string, code: Currency, limits?: MoneyLimits): Money {
  const scale = minorDigits(code);
  const digits = integer(limits?.digits ?? 24, 1, 1024);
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
  const m = money(value.minor, value.currency, limits);
  return { currency: m.currency, minor: String(m.minor) };
}
export function decodeMoney(value: WireMoney, limits?: MoneyLimits): Money {
  const digits = integer(limits?.digits ?? 24, 1, 1024);
  const minor = value?.minor;
  if (typeof minor !== 'string' || minor.length > digits + 1 || !/^(0|-?[1-9][0-9]*)$/.test(minor))
    throw new CommerceError('invalid');
  return money(BigInt(minor), currency(value.currency), limits);
}
export function add(a: Money, b: Money, limits?: MoneyLimits): Money {
  const code = a.currency;
  const otherCode = b.currency;
  if (code !== otherCode) throw new CurrencyMismatchError();
  return money(
    money(a.minor, code, limits).minor + money(b.minor, otherCode, limits).minor,
    code,
    limits,
  );
}
export function roundRatio(n: bigint, d: bigint, mode: Rounding, limits?: MoneyLimits): bigint {
  bound(n, (limits?.digits ?? 24) + (limits?.rateDigits ?? 18));
  bound(d, limits?.rateDigits ?? 18);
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
  const { minor, currency: code } = money(total.minor, total.currency, limits);
  const count = boundedList(shares, limits?.maxShares ?? 100).length;
  const weights = new Map<string, bigint>();
  let basis = 0n;
  for (let i = 0; i < count; i++) {
    const share = shares[i]!;
    const key = id(share.id);
    const weight = bound(share.weight, limits?.digits ?? 24);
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
  if (value.currency !== expected) throw new CurrencyMismatchError();
  const result = money(value.minor, expected);
  if (result.minor < 0n) throw new CommerceError('invalid');
  return result;
}
