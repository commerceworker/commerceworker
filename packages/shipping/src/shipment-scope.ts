import { type Currency, currency, nonnegative } from '@commerceworker/money';
import {
  boundedList,
  context,
  identifier,
  natural,
  requireValid,
  uniqueIndex,
} from '@commerceworker/util';
import type { ShippingRequest } from './index.ts';

/**
 * Reads each field of an untrusted shipping request once and validates the copies. Malformed
 * input throws a CommerceError.
 */
export function shipmentScope(
  input: ShippingRequest,
  maxLines: number,
  maxQuantity: number,
): {
  readonly tenant: string;
  readonly currency: Currency;
  readonly zone: string;
  readonly service: string;
  readonly at: number;
  readonly lineCount: number;
} {
  requireValid(input !== null && typeof input === 'object');
  const { ctx, currency: code, zone, service, at, lines } = input;
  const { tenant } = context(ctx);
  const scoped = currency(code);
  const copies = boundedList(lines, maxLines).map((line) => {
    requireValid(line !== null && typeof line === 'object');
    const { id, quantity, weightGrams, net } = line;
    requireValid(net !== null && typeof net === 'object');
    return {
      id: identifier(id),
      quantity: natural(quantity, 1, maxQuantity),
      weightGrams: natural(weightGrams, 0),
      net: nonnegative(net, scoped),
    };
  });
  uniqueIndex(copies, (line) => line.id, maxLines);
  return {
    tenant,
    currency: scoped,
    zone: identifier(zone),
    service: identifier(service),
    at: natural(at, 0),
    lineCount: copies.length,
  };
}
