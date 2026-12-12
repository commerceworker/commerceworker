import { type Currency, currency, nonnegative } from '@commerceworker/money';
import {
  boundedList,
  context,
  type Id,
  identifier,
  natural,
  requireValid,
  uniqueIndex,
} from '@commerceworker/util';
import type { TaxLine, TaxRequest } from './index.ts';

export interface TaxScope {
  readonly tenant: Id<'tenant'>;
  readonly currency: Currency;
  readonly zone: string;
  readonly service: string | null;
  readonly policy: string;
  readonly at: number;
  readonly lines: readonly TaxLine[];
}

/**
 * Reads every field of an untrusted tax request once, validates the copies and returns them.
 * Malformed input throws a CommerceError.
 */
export function taxScope(input: TaxRequest, maxLines: number): TaxScope {
  requireValid(input !== null && typeof input === 'object');
  const { ctx, currency: code, zone, service, policy, at, lines } = input;
  const { tenant } = context(ctx);
  const scoped = currency(code);
  const copies = boundedList(lines, maxLines).map((line): TaxLine => {
    requireValid(line !== null && typeof line === 'object');
    const { id: lineId, taxClass, basis } = line;
    requireValid(basis !== null && typeof basis === 'object');
    return {
      id: identifier(lineId),
      taxClass: identifier(taxClass),
      basis: nonnegative(basis, scoped),
    };
  });
  uniqueIndex(copies, (l) => l.id, maxLines);
  return {
    tenant,
    currency: scoped,
    zone: identifier(zone),
    service: service === null ? null : identifier(service),
    policy: identifier(policy),
    at: natural(at, 0),
    lines: copies,
  };
}
