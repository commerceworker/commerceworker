import {
  fundExponents as funds20260917,
  exponents as sales20260917,
} from './currencies-2026-09-17.ts';

export { currencyRevision, exponents, fundExponents } from './currencies-2026-09-17.ts';
/** Retain every shipped table when selecting a newer table for admission. */
export const currencyTables: Readonly<Record<string, readonly Readonly<Record<string, number>>[]>> =
  Object.freeze({
    '2026-09-17': Object.freeze([sales20260917, funds20260917]),
  });
