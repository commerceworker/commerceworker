import type { Payment } from '@commerceworker/payment';
import { requireValid } from '@commerceworker/util';
import type { Order } from './order.ts';
import type { ArchivedQuote } from './snapshot.ts';

export type PaymentComponent = Readonly<{ id: string; units: number; minor: string }>;

/**
 * The payment components an order's payment must carry, derived from its archived quote: one
 * `line_<i>` per quote line at its discounted net amount and quantity, `freight` at the shipping
 * charge when a service is selected, and one `tax_<j>` per additional tax allocation at that line's
 * quantity (one unit for freight tax). `<i>` and `<j>` index the quote's `lines` and `taxes`.
 */
export function paymentComponents(quote: ArchivedQuote): readonly PaymentComponent[] {
  const quantities = new Map(quote.lines.map((l) => [l.id, l.quantity]));
  return [
    ...quote.lines.map((l, i) => ({ id: `line_${i}`, units: l.quantity, minor: l.net })),
    ...(quote.service ? [{ id: 'freight', units: 1, minor: quote.freight.charge }] : []),
    ...quote.taxes.flatMap((t, j) =>
      t.inclusion === 'additional'
        ? [{ id: `tax_${j}`, units: quantities.get(t.lineId) ?? 1, minor: t.amount }]
        : [],
    ),
  ];
}

/** Placement requires exactly the derived components, none of them refunded or reserved. */
export function verifyPlacementComponents(payment: Payment, quote: ArchivedQuote): void {
  const expected = paymentComponents(quote);
  const actual = new Map(payment.components.map((c) => [c.id, c]));
  requireValid(
    actual.size === payment.components.length &&
      expected.length === actual.size &&
      expected.every((e) => {
        const c = actual.get(e.id);
        return (
          c !== undefined &&
          c.units === e.units &&
          c.minor === e.minor &&
          c.returned === 0 &&
          c.reserved === 0
        );
      }),
  );
}

function noPendingRefund(payment: Payment): void {
  requireValid(payment.components.every((c) => c.reserved === 0));
}

/**
 * Dispatch needs captured funds for every unit it ships. A pending refund blocks it. For each order
 * line in the shipment, the line's dispatched total after this shipment may not exceed the units
 * still funded (units minus returned) on the line's merchandise component or on any of its
 * additional tax components. Freight refunds do not block dispatch.
 */
export function verifyDispatchFunding(
  payment: Payment,
  quote: ArchivedQuote,
  next: Order,
  lineIds: Iterable<string>,
): void {
  noPendingRefund(payment);
  const components = new Map(payment.components.map((c) => [c.id, c]));
  for (const lineId of new Set(lineIds)) {
    const index = quote.lines.findIndex((l) => l.id === lineId);
    const line = next.lines.find((l) => l.id === lineId);
    requireValid(index >= 0 && line);
    const backing = [
      `line_${index}`,
      ...quote.taxes.flatMap((t, j) =>
        t.lineId === lineId && t.inclusion === 'additional' ? [`tax_${j}`] : [],
      ),
    ];
    for (const id of backing) {
      const c = components.get(id);
      requireValid(c && line.dispatched <= c.units - c.returned);
    }
  }
}

/** Close requires that no refund is pending. Settled refunds after delivery do not block it. */
export function verifyCloseFunding(payment: Payment): void {
  noPendingRefund(payment);
}
