import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  allocatableOrderQuantities,
  decideOrder,
  type Order,
  type OrderCommand,
} from '@commerceworker/order';

const placed: Order = {
  id: 'po',
  tenant: 'shop',
  checkoutId: 'checkout',
  reservationId: 'hold',
  version: 1,
  state: 'placed',
  quoteHash: 'a'.repeat(64),
  currency: 'USD',
  payable: '500',
  lines: [
    { id: 'A', kind: 'physical', ordered: 2, allocated: 0, dispatched: 0, delivered: 0 },
    { id: 'B', kind: 'physical', ordered: 1, allocated: 0, dispatched: 0, delivered: 0 },
  ],
  fulfillments: [],
};
const slice = (lineId: string, quantity = 1) => ({ lineId, location: 'west', quantity });
const allocate = (o: Order, id: string, lines: ReturnType<typeof slice>[]) =>
  decideOrder(o, { kind: 'allocate', fulfillmentId: id, lines });
const step = (o: Order, kind: 'dispatch' | 'deliver', id: string) =>
  decideOrder(o, { kind, fulfillmentId: id });

const placedWithShipment = allocate(placed, 'f1', [slice('A')]);
const partial = allocate(step(placedWithShipment, 'dispatch', 'f1'), 'f2', [slice('B')]);
const fulfilled = step(allocate(placed, 'f1', [slice('A', 2), slice('B')]), 'dispatch', 'f1');
const delivered = step(fulfilled, 'deliver', 'f1');
const closed = decideOrder(delivered, { kind: 'close' });
const cancelling = decideOrder(placedWithShipment, { kind: 'cancel' });
const cancelled: Order = { ...cancelling, state: 'cancelled' };

type Kind = OrderCommand['kind'];
const rows: readonly {
  name: string;
  order: Order;
  target: { dispatch: string; deliver: string; withdraw: string };
  allowed: readonly Kind[];
}[] = [
  {
    name: 'placed',
    order: placedWithShipment,
    target: { dispatch: 'f1', deliver: 'f1', withdraw: 'f1' },
    allowed: ['allocate', 'dispatch', 'withdraw', 'cancel'],
  },
  {
    name: 'partially_fulfilled',
    order: partial,
    target: { dispatch: 'f2', deliver: 'f1', withdraw: 'f2' },
    allowed: ['allocate', 'dispatch', 'deliver', 'withdraw'],
  },
  {
    name: 'fulfilled',
    order: fulfilled,
    target: { dispatch: 'f1', deliver: 'f1', withdraw: 'f1' },
    allowed: ['deliver'],
  },
  {
    name: 'fulfilled and delivered',
    order: delivered,
    target: { dispatch: 'f1', deliver: 'f1', withdraw: 'f1' },
    allowed: ['close'],
  },
  {
    name: 'closed',
    order: closed,
    target: { dispatch: 'f1', deliver: 'f1', withdraw: 'f1' },
    allowed: [],
  },
  {
    name: 'cancelling',
    order: cancelling,
    target: { dispatch: 'f1', deliver: 'f1', withdraw: 'f1' },
    allowed: [],
  },
  {
    name: 'cancelled',
    order: cancelled,
    target: { dispatch: 'f1', deliver: 'f1', withdraw: 'f1' },
    allowed: [],
  },
];
const expectedState: Partial<Record<Kind, Partial<Record<string, Order['state']>>>> = {
  dispatch: { placed: 'partially_fulfilled' },
  cancel: { placed: 'cancelling' },
  close: { 'fulfilled and delivered': 'closed' },
};

test('decideOrder accepts exactly the documented state and command pairs', () => {
  for (const row of rows) {
    const commands: Record<Kind, OrderCommand> = {
      allocate: { kind: 'allocate', fulfillmentId: 'new', lines: [slice('A')] },
      dispatch: { kind: 'dispatch', fulfillmentId: row.target.dispatch },
      deliver: { kind: 'deliver', fulfillmentId: row.target.deliver },
      withdraw: { kind: 'withdraw', fulfillmentId: row.target.withdraw },
      cancel: { kind: 'cancel' },
      close: { kind: 'close' },
    };
    for (const [kind, command] of Object.entries(commands) as [Kind, OrderCommand][]) {
      const label = `${row.name} × ${kind}`;
      if (row.allowed.includes(kind)) {
        const next = decideOrder(row.order, command);
        assert.equal(next.version, row.order.version + 1, label);
        assert.equal(next.state, expectedState[kind]?.[row.name] ?? row.order.state, label);
      } else assert.throws(() => decideOrder(row.order, command), { code: 'invalid' }, label);
    }
  }
});

test('decideOrder rejects malformed commands as invalid', () => {
  for (const command of [
    null,
    'cancel',
    [],
    { kind: 'refund' },
    { kind: 'cancel', extra: 1 },
    { kind: 'dispatch' },
    { kind: 'dispatch', fulfillmentId: 'bad id' },
    { kind: 'allocate', fulfillmentId: 'n', lines: 'A' },
  ])
    assert.throws(() => decideOrder(placedWithShipment, command as never), { code: 'invalid' });
});

test('readOrder rejects tampered orders', () => {
  const shipment = partial.fulfillments[0]!;
  const cases: [string, Record<string, unknown>][] = [
    ['an unknown currency', { ...partial, currency: 'ABC' }],
    ['a lowercase currency', { ...partial, currency: 'usd' }],
    ['an extra field', { ...partial, note: 'x' }],
    ['a zero version', { ...partial, version: 0 }],
    ['an unknown state', { ...partial, state: 'shipped' }],
    ['a state that disagrees with the lines', { ...partial, state: 'placed' }],
    ['a malformed digest', { ...partial, quoteHash: 'A'.repeat(64) }],
    ['a padded payable', { ...partial, payable: '0500' }],
    ['a numeric payable', { ...partial, payable: 500 }],
    [
      'counts that disagree with shipments',
      { ...partial, lines: partial.lines.map((l) => ({ ...l, dispatched: 0 })) },
    ],
    [
      'a shipment of another order',
      { ...partial, fulfillments: [{ ...shipment, orderId: 'other' }, partial.fulfillments[1]] },
    ],
    ['duplicate line ids', { ...placed, lines: [placed.lines[0], placed.lines[0]] }],
    ['an allocation on a cancelled order', { ...placedWithShipment, state: 'cancelled' }],
    ['a closed order with undelivered units', { ...fulfilled, state: 'closed' }],
  ];
  for (const [name, order] of cases)
    assert.throws(
      () => allocatableOrderQuantities(order as never),
      (error: { code?: string }) =>
        error.code === 'invalid' || error.code === 'currency' || assert.fail(name),
      name,
    );
  assert.equal(allocatableOrderQuantities(partial).get('A'), 1);
});
