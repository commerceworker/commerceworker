import { type Currency, currency, nonnegative } from '@commerce-primitives/money';
import { context, id, integer, uniqueIndex } from '@commerce-primitives/util';
import type { ShippingRequest } from './index.ts';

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
  const { tenant } = context(input.ctx);
  const code = currency(input.currency);
  const zone = id(input.zone);
  const service = id(input.service);
  const at = integer(input.at, 0);
  const lines = uniqueIndex(input.lines, (line) => line.id, maxLines);
  for (const line of lines.values()) {
    integer(line.quantity, 1, maxQuantity);
    integer(line.weightGrams, 0);
    nonnegative(line.net, code);
  }
  return { tenant, currency: code, zone, service, at, lineCount: lines.size };
}
