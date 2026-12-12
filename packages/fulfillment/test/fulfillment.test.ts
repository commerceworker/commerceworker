import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  decideFulfillment,
  type Fulfillment,
  type FulfillmentLine,
  fulfillmentQuantities,
} from '@commerce-primitives/fulfillment';

const f: Fulfillment = {
  id: 'shipment',
  orderId: 'order',
  state: 'pending',
  lines: [{ lineId: 'book', quantity: 1, location: 'west' }],
};
test('fulfillment transitions conserve the assigned slices', () => {
  const a = decideFulfillment(f, 'allocate'),
    d = decideFulfillment(a, 'dispatch');
  assert.equal(decideFulfillment(d, 'deliver').state, 'delivered');
  assert.equal(decideFulfillment(a, 'cancel').state, 'cancelled');
  assert.equal(decideFulfillment(f, 'cancel').state, 'cancelled');
  for (const command of ['allocate', 'dispatch', 'cancel'] as const)
    assert.throws(() => decideFulfillment(d, command));
  assert.throws(() => decideFulfillment({ ...f, lines: [...f.lines, ...f.lines] }, 'allocate'));
  assert.throws(() =>
    decideFulfillment(
      { ...f, lines: [...f.lines, { lineId: 'digital', quantity: 1, location: null }] },
      'allocate',
    ),
  );
});

test('allocation requires a fulfillment line at every position within the slice limit', () => {
  const line = f.lines[0]!;
  for (const entries of [[], [[0, line]], [[1, line]]] as const) {
    const lines = new Array<FulfillmentLine>(2);
    for (const [index, value] of entries) lines[index] = value;
    assert.throws(() => decideFulfillment({ ...f, lines }, 'allocate', 2), { code: 'invalid' });
    assert.throws(() => decideFulfillment({ ...f, lines }, 'allocate', 1), { code: 'capacity' });
  }
});

test('fulfillment quantities group warehouse slices by line and reject unsafe sums', () => {
  const west = { lineId: 'book', location: 'west', quantity: 2 };
  const east = { ...west, location: 'east', quantity: 3 };
  const lines = [west, { ...west, lineId: 'pen' }, east];
  assert.deepEqual(
    fulfillmentQuantities(lines),
    new Map([
      ['book', 5],
      ['pen', 2],
    ]),
  );
  assert.deepEqual(fulfillmentQuantities([{ ...west, location: null }]), new Map([['book', 2]]));
  assert.throws(() => fulfillmentQuantities(lines, 2), { code: 'capacity' });
  assert.throws(() => fulfillmentQuantities([west, west]), { code: 'invalid' });
  assert.throws(
    () => fulfillmentQuantities([west, { ...east, quantity: Number.MAX_SAFE_INTEGER }]),
    { code: 'invalid' },
  );
});
