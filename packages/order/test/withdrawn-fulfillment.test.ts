import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allocatableOrderQuantities, decideOrder, type Order } from '@commerce-primitives/order';

test('withdrawn shipments stay within the ordered quantity individually and free units for reuse', () => {
  const order: Order = {
    id: 'po',
    tenant: 'shop',
    checkoutId: 'checkout',
    reservationId: 'hold',
    version: 1,
    state: 'placed',
    quoteHash: 'a'.repeat(64),
    currency: 'USD',
    payable: '300',
    lines: [
      { id: 'book', kind: 'physical', ordered: 3, allocated: 0, dispatched: 0, delivered: 0 },
    ],
    fulfillments: [],
  };
  const mixed = {
    ...order,
    lines: [
      ...order.lines,
      { ...order.lines[0]!, id: 'license', kind: 'digital' as const, ordered: 2 },
    ],
  };
  const grant = decideOrder(mixed, {
    kind: 'allocate',
    fulfillmentId: 'grant',
    lines: [{ lineId: 'license', location: null, quantity: 1 }],
  });
  assert.deepEqual(
    allocatableOrderQuantities(grant),
    new Map([
      ['book', 3],
      ['license', 1],
    ]),
  );
  const lines = [
    { lineId: 'book', location: 'west', quantity: 1 },
    { lineId: 'book', location: 'east', quantity: 2 },
  ];
  const allocated = decideOrder(order, { kind: 'allocate', fulfillmentId: 'first', lines });
  const dispatched = decideOrder(allocated, {
    kind: 'dispatch',
    fulfillmentId: 'first',
    lines: [...lines].reverse(),
  });
  const delivered = decideOrder(dispatched, {
    kind: 'deliver',
    fulfillmentId: 'first',
    lines: [...lines].reverse(),
  });
  assert.equal(delivered.lines[0]?.delivered, 3);
  const withdrawn = decideOrder(allocated, { kind: 'withdraw', fulfillmentId: 'first' });
  assert.equal(allocatableOrderQuantities(allocated).get('book'), 0);
  assert.equal(allocatableOrderQuantities(withdrawn).get('book'), 3);
  assert.equal(allocatableOrderQuantities(withdrawn, 100, 1).get('book'), 0);
  assert.equal(
    allocatableOrderQuantities(decideOrder(withdrawn, { kind: 'cancel' })).get('book'),
    0,
  );
  const replacement = { kind: 'allocate' as const, fulfillmentId: 'second', lines };
  const shipment = withdrawn.fulfillments[0]!;
  const inconsistent = {
    ...withdrawn,
    fulfillments: [{ ...shipment, lines: lines.map((line) => ({ ...line, quantity: 2 })) }],
  };
  assert.throws(() => allocatableOrderQuantities(inconsistent), { code: 'invalid' });
  const partial = decideOrder(withdrawn, { ...replacement, lines: [lines[0]!] });
  const shipped = decideOrder(partial, { kind: 'dispatch', fulfillmentId: 'second' });
  assert.equal(allocatableOrderQuantities(shipped).get('book'), 2);
  assert.equal(
    allocatableOrderQuantities(
      decideOrder(shipped, { kind: 'deliver', fulfillmentId: 'second' }),
    ).get('book'),
    2,
  );
  assert.throws(() => decideOrder(inconsistent, replacement), { code: 'invalid' });
  assert.equal(decideOrder(withdrawn, replacement).lines[0]?.allocated, 3);
});
