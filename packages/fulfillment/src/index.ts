import { boundedList, fields, identifier, natural, requireValid } from '@commerce-primitives/util';
export type FulfillmentLine = Readonly<{
  lineId: string;
  location: string | null;
  quantity: number;
}>;
export type Fulfillment = Readonly<{
  id: string;
  orderId: string;
  state: 'pending' | 'allocated' | 'dispatched' | 'delivered' | 'cancelled';
  lines: readonly FulfillmentLine[];
}>;
export type FulfillmentCommand = 'allocate' | 'dispatch' | 'deliver' | 'cancel';
export function fulfillmentLines(
  input: readonly FulfillmentLine[],
  limit = 100,
): readonly FulfillmentLine[] {
  const seen = new Set<string>();
  const lines = boundedList(input, limit).map((line) => {
    fields(line, ['lineId', 'location', 'quantity']);
    const lineId = identifier(line.lineId),
      location = line.location === null ? null : identifier(line.location);
    const key = JSON.stringify([lineId, location]);
    requireValid(!seen.has(key));
    seen.add(key);
    return { lineId, location, quantity: natural(line.quantity, 1) };
  });
  requireValid(
    lines.length > 0 && lines.every((l) => (l.location === null) === (lines[0]!.location === null)),
  );
  return lines;
}
export function fulfillmentQuantities(
  input: readonly FulfillmentLine[],
  limit = 100,
): ReadonlyMap<string, number> {
  const totals = new Map<string, number>();
  for (const line of fulfillmentLines(input, limit))
    totals.set(line.lineId, natural((totals.get(line.lineId) ?? 0) + line.quantity));
  return totals;
}
export function fulfillment(input: Fulfillment, limit = 100): Fulfillment {
  fields(input, ['id', 'orderId', 'state', 'lines']);
  const state = input.state;
  requireValid(['pending', 'allocated', 'dispatched', 'delivered', 'cancelled'].includes(state));
  return {
    id: identifier(input.id),
    orderId: identifier(input.orderId),
    state,
    lines: fulfillmentLines(input.lines, limit),
  };
}
export function decideFulfillment(
  input: Fulfillment,
  command: FulfillmentCommand,
  limit = 100,
): Fulfillment {
  const f = fulfillment(input, limit);
  switch (command) {
    case 'allocate':
      requireValid(f.state === 'pending');
      return { ...f, state: 'allocated' };
    case 'dispatch':
      requireValid(f.state === 'allocated');
      return { ...f, state: 'dispatched' };
    case 'deliver':
      requireValid(f.state === 'dispatched');
      return { ...f, state: 'delivered' };
    case 'cancel':
      requireValid(f.state === 'pending' || f.state === 'allocated');
      return { ...f, state: 'cancelled' };
    default:
      requireValid(false);
  }
}
