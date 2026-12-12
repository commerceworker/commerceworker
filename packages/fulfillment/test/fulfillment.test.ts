import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  decideFulfillment,
  type Fulfillment,
  type FulfillmentCommand,
  type FulfillmentLimits,
  type FulfillmentLine,
  fulfillmentQuantities,
} from '@commerceworker/fulfillment';
import { CommerceError } from '@commerceworker/util';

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

const commands = ['allocate', 'dispatch', 'deliver', 'cancel'] as const;
const isInvalid = (error: unknown) => error instanceof CommerceError && error.code === 'invalid';

test('fulfillment rejects unknown commands, states and fields as invalid', () => {
  for (const command of ['ship', '', null, 1])
    assert.throws(() => decideFulfillment(f, command as unknown as FulfillmentCommand), isInvalid);
  for (const input of [
    { ...f, state: 'lost' },
    { ...f, extra: true },
    { ...f, lines: [{ ...f.lines[0]!, extra: 1 }] },
    null,
    'pending',
  ])
    assert.throws(() => decideFulfillment(input as unknown as Fulfillment, 'allocate'), isInvalid);
});

test('fulfillment rejects zero, negative and fractional slice quantities', () => {
  for (const quantity of [0, -1, 1.5])
    assert.throws(
      () => decideFulfillment({ ...f, lines: [{ ...f.lines[0]!, quantity }] }, 'allocate'),
      isInvalid,
    );
});

test('fulfillment refuses transitions outside the state machine', () => {
  const allocated = decideFulfillment(f, 'allocate');
  const dispatched = decideFulfillment(allocated, 'dispatch');
  const delivered = decideFulfillment(dispatched, 'deliver');
  const cancelled = decideFulfillment(f, 'cancel');
  assert.throws(() => decideFulfillment(f, 'deliver'), isInvalid);
  assert.throws(() => decideFulfillment(f, 'dispatch'), isInvalid);
  assert.throws(() => decideFulfillment(allocated, 'deliver'), isInvalid);
  assert.throws(() => decideFulfillment(allocated, 'allocate'), isInvalid);
  assert.throws(() => decideFulfillment(dispatched, 'cancel'), isInvalid);
  for (const command of commands) {
    assert.throws(() => decideFulfillment(delivered, command), isInvalid);
    assert.throws(() => decideFulfillment(cancelled, command), isInvalid);
  }
});

test('fulfillment enforces a per-slice quantity limit, 1,000,000 by default', () => {
  const sized = (quantity: number): Fulfillment => ({
    ...f,
    lines: [{ ...f.lines[0]!, quantity }],
  });
  // The legacy slice-limit form, which order uses, admits any quantity order can admit.
  assert.equal(decideFulfillment(sized(1_000_000), 'allocate').state, 'allocated');
  assert.equal(decideFulfillment(sized(20_000), 'allocate', 100).state, 'allocated');
  assert.throws(() => decideFulfillment(sized(1_000_001), 'allocate'), isInvalid);
  assert.throws(
    () => decideFulfillment(sized(10_001), 'allocate', { maxQuantity: 10_000 }),
    isInvalid,
  );
  assert.equal(
    decideFulfillment(sized(10_000), 'allocate', { maxQuantity: 10_000 }).state,
    'allocated',
  );
  assert.throws(() => decideFulfillment(sized(6), 'allocate', { maxQuantity: 5 }), isInvalid);
  assert.throws(
    () =>
      decideFulfillment(
        { ...f, lines: [...f.lines, { ...f.lines[0]!, location: 'east' }] },
        'allocate',
        { maxLines: 1 },
      ),
    { code: 'capacity' },
  );
  for (const limits of [{ maxQuantity: 0 }, { maxQuantity: 1_000_001 }, { maxSlices: 1 }, 0])
    assert.throws(() => decideFulfillment(f, 'allocate', limits as FulfillmentLimits), RangeError);
});
