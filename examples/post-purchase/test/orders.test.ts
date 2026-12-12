import assert from 'node:assert/strict';
import { test } from 'node:test';
import { money } from '@commerceworker/money';
import { archiveQuote, OrderService, pendingDeliveryQuantities } from '@commerceworker/order';
import { QuoteEngine, totalQuote } from '@commerceworker/pricing';
import { id } from '@commerceworker/util';
import { basket } from '../../quotes/basket.ts';
import { DispatchExport, type DispatchNotice, type ShipmentReceiver } from '../dispatch-export.ts';
import { placedOrder, shipOrder } from '../ship-order.ts';

const s = new AbortController().signal;
async function fixture() {
  const { options, request } = basket(1);
  const quote = await new QuoteEngine(options).quote(
    { ...request, lines: [{ ...request.lines[0]!, quantity: 2 }] },
    s,
  );
  return { ctx: request.ctx, clock: options.clock, quote };
}
test('two partial shipments and competing dispatches consume exactly the purchased units', async () => {
  const { ctx, clock, quote } = await fixture();
  await shipOrder(ctx, clock, quote, s);
});
test('allocation replay checks the revision, fulfillment and requested slices after dispatch', async () => {
  const { ctx, clock, quote } = await fixture();
  const { orders, store, payments, c } = await placedOrder(ctx, clock, quote, s);
  const line = { lineId: quote.lines[0]!.id, location: 'west', quantity: 1 };
  const allocate = () =>
    orders.apply(
      c('pick', 1),
      'order',
      { kind: 'allocate', fulfillmentId: 'box', lines: [line] },
      s,
    );
  const original = await allocate();
  await payments.execute(c('capture', 2), { kind: 'capture', paymentId: 'order' }, s);
  const dispatched = await orders.apply(
    c('ship', 2),
    'order',
    { kind: 'dispatch', fulfillmentId: 'box' },
    s,
  );
  const shipment = original.fulfillments[0]!;
  const checkpoint = (await store.read(ctx, null, 200, s)).checkpoint;
  const lookup = store.receipt.bind(store);
  for (const result of [
    { ...original, version: 3 },
    { ...original, fulfillments: [{ ...shipment, id: 'other' }] },
    { ...original, fulfillments: [{ ...shipment, lines: [{ ...line, location: 'east' }] }] },
    { ...dispatched, version: original.version },
  ]) {
    store.receipt = async (...args) => {
      const receipt = await lookup(...args);
      return receipt && { ...receipt, result };
    };
    await assert.rejects(allocate(), { code: 'invalid' });
  }
  store.receipt = lookup;
  assert.deepEqual(await allocate(), original);
  assert.deepEqual(await orders.load(ctx, 'order', s), dispatched);
  assert.deepEqual((await store.read(ctx, checkpoint, 200, s)).items, []);
});
test('placement replay verifies the archived quote and the order links', async () => {
  const { ctx, clock, quote } = await fixture();
  const { orders, store, placement, c } = await placedOrder(ctx, clock, quote, s);
  const place = () => orders.place(c('place', 0), 'order', placement, s);
  const original = await place();
  const lookup = store.receipt.bind(store);
  for (const result of [
    { ...original, reservationId: 'other' },
    { ...original, checkoutId: 'another' },
    { ...original, quoteHash: '0'.repeat(64) },
    { ...original, payable: '0' },
    { ...original, lines: original.lines.map((line) => ({ ...line, ordered: line.ordered + 1 })) },
  ]) {
    store.receipt = async (...args) => {
      const receipt = await lookup(...args);
      return receipt && { ...receipt, result };
    };
    await assert.rejects(place(), { code: 'invalid' });
  }
  store.receipt = lookup;
  assert.deepEqual(await place(), original);
});
test('ERP records each partial shipment once across a lost acknowledgement and worker restart', async () => {
  const { ctx, quote, clock } = await fixture();
  const { orders, payments, store, c } = await placedOrder(ctx, clock, quote, s);
  await payments.execute(c('capture', 2), { kind: 'capture', paymentId: 'order' }, s);
  let checkpoint = (await store.read(ctx, null, 200, s)).checkpoint;
  let version = 1;
  const slices = [{ lineId: quote.lines[0]!.id, location: 'west', quantity: 1 }];
  for (const fulfillmentId of ['first', 'second']) {
    for (const command of [
      { kind: 'allocate', fulfillmentId, lines: slices },
      { kind: 'dispatch', fulfillmentId },
      { kind: 'deliver', fulfillmentId },
    ] as const) {
      version = (await orders.apply(c(command.kind + fulfillmentId, version), 'order', command, s))
        .version;
    }
  }
  const invoices = new Map<string, DispatchNotice>();
  const deliveries: string[] = [];
  let loseReply = true;
  const erp: ShipmentReceiver = {
    recordDispatch: async (notice) => {
      const key = JSON.stringify([notice.tenant, notice.orderId, notice.fulfillmentId]);
      const prior = invoices.get(key);
      if (prior) assert.deepEqual(notice, prior);
      else invoices.set(key, structuredClone(notice));
      deliveries.push(notice.fulfillmentId);
      if (notice.fulfillmentId === 'second' && loseReply) {
        loseReply = false;
        throw Error('Acknowledgement lost');
      }
    },
  };
  const worker = new DispatchExport(store, orders, erp);
  const before = checkpoint;
  await assert.rejects(async () => {
    checkpoint = await worker.forwardPage(ctx, checkpoint, s);
  }, /Acknowledgement lost/);
  assert.equal(checkpoint, before);
  const restarted = new DispatchExport(store, orders, erp);
  checkpoint = await restarted.forwardPage(ctx, checkpoint, s);
  assert.notEqual(checkpoint, before);
  assert.equal(await restarted.forwardPage(ctx, checkpoint, s), checkpoint);
  assert.deepEqual(deliveries, ['first', 'second', 'first', 'second']);
  assert.deepEqual(
    [...invoices.values()],
    ['first', 'second'].map((fulfillmentId) => ({
      tenant: ctx.tenant,
      orderId: 'order',
      fulfillmentId,
      lines: slices,
    })),
  );
});
for (const transition of ['dispatch', 'withdraw'] as const) {
  test(`the fulfillment record limit preserves history and permits retry after ${transition}`, async () => {
    const { ctx, clock, quote } = await fixture();
    const { options, c, payments, store } = await placedOrder(ctx, clock, quote, s);
    await using limited = new OrderService({ ...options, fulfillments: 1 });
    await payments.execute(c('capture', 2), { kind: 'capture', paymentId: 'order' }, s);
    const allocate = {
      kind: 'allocate' as const,
      fulfillmentId: 'first',
      lines: [{ lineId: quote.lines[0]!.id, location: 'west', quantity: 1 }],
    };
    const first = await limited.apply(c('first', 1), 'order', allocate, s);
    const move = (lines: typeof allocate.lines) =>
      limited.apply(
        c('move', first.version),
        'order',
        { kind: transition, fulfillmentId: 'first', lines },
        s,
      );
    await assert.rejects(move([{ ...allocate.lines[0]!, location: 'east' }]), { code: 'invalid' });
    const next = await move(allocate.lines);
    assert.deepEqual(await move(allocate.lines), next);
    await assert.rejects(move([{ ...allocate.lines[0]!, quantity: 2 }]), { code: 'idempotency' });
    const command = c('second', next.version);
    const second = { ...allocate, fulfillmentId: 'second' };
    const events = await store.read(ctx, null, 200, s);
    await assert.rejects(limited.apply(command, 'order', second, s), { code: 'capacity' });
    await assert.rejects(limited.apply(command, 'order', allocate, s), { code: 'invalid' });
    assert.deepEqual(await limited.load(ctx, 'order', s), next);
    assert.deepEqual(await store.read(ctx, null, 200, s), events);
    await using expanded = new OrderService({ ...options, fulfillments: 2 });
    const resumed = await expanded.apply(command, 'order', second, s);
    assert.deepEqual(resumed.fulfillments[0], next.fulfillments[0]);
    assert.equal(resumed.fulfillments[1]?.state, 'allocated');
    assert.deepEqual(await expanded.apply(command, 'order', second, s), resumed);
  });
}
test('cancellation releases stock, survives a lost refund reply and clears the due marker', async () => {
  const { ctx, clock, quote } = await fixture();
  const { store, orders, inventory, payments, c, options } = await placedOrder(
    ctx,
    clock,
    quote,
    s,
    true,
  );
  await payments.execute(c('capture', 2), { kind: 'capture', paymentId: 'order' }, s);
  const f = await orders.apply(
    c('ship', 1),
    'order',
    {
      kind: 'allocate',
      fulfillmentId: 'ship',
      lines: [{ lineId: quote.lines[0]!.id, quantity: 1, location: 'west' }],
    },
    s,
  );
  const pending = await orders.apply(c('cancel', f.version), 'order', { kind: 'cancel' }, s);
  assert.equal(pending.fulfillments[0]?.state, 'cancelled');
  assert.equal((await inventory.level(ctx, { location: 'west', sku: 'SKU' }, s))?.allocated, 0);
  assert.equal((await orders.resumeCancellation(ctx, 'order', s)).state, 'cancelling');
  const restarted = new OrderService(options);
  assert.equal((await restarted.resumeCancellation(ctx, 'order', s)).state, 'cancelled');
  assert.equal((await restarted.resumeCancellation(ctx, 'order', s)).state, 'cancelled');
  const refunded = await payments.load(ctx, 'order', s);
  assert.ok(refunded?.components.length);
  assert.ok(refunded.components.every((component) => component.returned === component.units));
  assert.deepEqual((await store.due(ctx, { queue: 'order_cancellation' }, s)).items, []);
  assert.equal((await inventory.level(ctx, { location: 'west', sku: 'SKU' }, s))?.onHand, 2);
  clock.advance(10000);
  assert.deepEqual(
    (await restarted.history(ctx, 'order', s))?.discounts,
    quote.discounts.map((d) => ({ ...d, amount: String(d.amount.minor) })),
  );
  assert.equal(await restarted.history({ ...ctx, tenant: id('other') }, 'order', s), null);
});
test('cancellation workers can finish when the caller used the same command key', async () => {
  const { ctx, clock, quote } = await fixture();
  const { orders, options, payments, store, c } = await placedOrder(ctx, clock, quote, s);
  const command = c('complete_cancel', 1);
  const cancelling = await orders.apply(command, 'order', { kind: 'cancel' }, s);
  assert.equal(cancelling.state, 'cancelling');
  await using otherWorker = new OrderService(options);
  const [first, second] = await Promise.all([
    orders.resumeCancellation(ctx, 'order', s),
    otherWorker.resumeCancellation(ctx, 'order', s),
  ]);
  assert.equal(first.state, 'cancelled');
  assert.equal(first.version, cancelling.version + 1);
  assert.deepEqual(first, second);
  assert.deepEqual(await orders.apply(command, 'order', { kind: 'cancel' }, s), cancelling);
  assert.deepEqual(await orders.load(ctx, 'order', s), first);
  assert.equal((await payments.load(ctx, 'order', s))?.state, 'voided');
  assert.deepEqual((await store.due(ctx, { queue: 'order_cancellation' }, s)).items, []);
  const events = await store.read(ctx, null, 200, s);
  assert.equal(events.items.filter((event) => event.type === 'order.cancelled').length, 1);
});
test('placement, allocation and capture guards reject mismatches without consuming stock', async () => {
  const { ctx, clock, quote } = await fixture(),
    { orders, c, payments, placement } = await placedOrder(ctx, clock, quote, s);
  await assert.rejects(
    orders.place(
      c('tampered', 0),
      'other',
      { ...placement, quote: { ...quote, digest: '0'.repeat(64) } },
      s,
    ),
  );
  await assert.rejects(
    orders.apply(
      c('wrong', 1),
      'order',
      {
        kind: 'allocate',
        fulfillmentId: 'bad',
        lines: [{ lineId: quote.lines[0]!.id, location: 'east', quantity: 1 }],
      },
      s,
    ),
  );
  const allocated = await orders.apply(
    c('ship', 1),
    'order',
    {
      kind: 'allocate',
      fulfillmentId: 'ship',
      lines: [{ lineId: quote.lines[0]!.id, location: 'west', quantity: 1 }],
    },
    s,
  );
  await assert.rejects(
    orders.apply(
      c('dispatch', allocated.version),
      'order',
      { kind: 'dispatch', fulfillmentId: 'ship' },
      s,
    ),
  );
  const withdrawn = await orders.apply(
    c('withdraw', allocated.version),
    'order',
    { kind: 'withdraw', fulfillmentId: 'ship' },
    s,
  );
  await orders.apply(c('cancel', withdrawn.version), 'order', { kind: 'cancel' }, s);
  assert.equal((await orders.resumeCancellation(ctx, 'order', s)).state, 'cancelled');
  assert.equal((await payments.load(ctx, 'order', s))?.state, 'voided');
});
test('cancellation stops when inventory has consumed units absent from the order', async () => {
  const { ctx, clock, quote } = await fixture();
  const { orders, inventory, payments, store, c } = await placedOrder(ctx, clock, quote, s);
  const reservation = await inventory.load(ctx, 'hold', s);
  await inventory.settle(
    c('warehouse', reservation!.version),
    {
      kind: 'dispatch',
      id: 'hold',
      orderId: 'order',
      lines: [{ lineId: quote.lines[0]!.id, location: 'west', quantity: 1 }],
    },
    s,
  );
  const checkpoint = (await store.read(ctx, null, 200, s)).checkpoint;
  await assert.rejects(orders.apply(c('cancel', 1), 'order', { kind: 'cancel' }, s), {
    code: 'invalid',
  });
  assert.deepEqual((await store.read(ctx, checkpoint, 200, s)).items, []);
  assert.equal((await orders.load(ctx, 'order', s))?.state, 'placed');
  assert.equal((await payments.load(ctx, 'order', s))?.state, 'authorized');
});
for (const release of [true, false]) {
  test(
    release
      ? 'reservation release races a digital dispatch on a mixed order'
      : 'digital goods can ship after the physical reservation is fully consumed',
    async () => {
      const { options, request } = basket(2);
      await using engine = new QuoteEngine(options);
      const quote = await engine.quote(
        {
          ...request,
          lines: request.lines.map((line, index) =>
            index === 1 ? { ...line, variantId: 'download' } : line,
          ),
        },
        s,
      );
      const { ctx } = request;
      const { orders, inventory, payments, store, c } = await placedOrder(
        ctx,
        options.clock,
        quote,
        s,
      );
      await payments.execute(c('capture', 2), { kind: 'capture', paymentId: 'order' }, s);
      const digital = {
        kind: 'allocate' as const,
        fulfillmentId: 'grant',
        lines: [{ lineId: request.lines[1]!.id, location: null, quantity: 1 }],
      };
      let version = 1;
      if (!release) {
        await orders.apply(
          c('pick', version++),
          'order',
          {
            kind: 'allocate',
            fulfillmentId: 'box',
            lines: [{ lineId: request.lines[0]!.id, location: 'west', quantity: 1 }],
          },
          s,
        );
        await orders.apply(
          c('ship', version++),
          'order',
          { kind: 'dispatch', fulfillmentId: 'box' },
          s,
        );
        assert.equal((await inventory.load(ctx, 'hold', s))?.state, 'consumed');
      }
      const allocated = await orders.apply(c('grant', version), 'order', digital, s);
      const dispatch = () =>
        orders.apply(
          c('send', allocated.version),
          'order',
          { kind: 'dispatch', fulfillmentId: 'grant' },
          s,
        );
      if (release) {
        const commit = store.commit.bind(store);
        store.commit = async (...args) => {
          if (args[1].operation.key === 'send') {
            store.commit = commit;
            const reservation = await inventory.load(ctx, 'hold', s);
            await inventory.settle(
              c('release', reservation!.version),
              { kind: 'release', id: 'hold', checkoutId: 'checkout', orderId: 'order' },
              s,
            );
          }
          return commit(...args);
        };
        await assert.rejects(dispatch(), { code: 'conflict' });
        await assert.rejects(dispatch(), { code: 'invalid' });
        assert.deepEqual(await orders.load(ctx, 'order', s), allocated);
        await orders.apply(
          c('withdraw', allocated.version),
          'order',
          { kind: 'withdraw', fulfillmentId: 'grant' },
          s,
        );
        await assert.rejects(
          orders.apply(
            c('new', allocated.version + 1),
            'order',
            { ...digital, fulfillmentId: 'replacement' },
            s,
          ),
          { code: 'invalid' },
        );
        await orders.apply(c('cancel', allocated.version + 1), 'order', { kind: 'cancel' }, s);
        assert.equal((await orders.resumeCancellation(ctx, 'order', s)).state, 'cancelled');
      } else {
        assert.equal((await dispatch()).state, 'fulfilled');
      }
    },
  );
}
test('free digital grant closes an empty reservation without a financial effect', async () => {
  const { options, request } = basket(1),
    engine = new QuoteEngine(options);
  const quote = await engine.quote(
    {
      ...request,
      service: null,
      lines: [{ ...request.lines[0]!, variantId: 'download' }],
      rules: [
        {
          id: 'free',
          priority: 0,
          kind: 'percentage',
          bps: 10000,
          rounding: 'halfEven',
          startsAt: 0,
          endsAt: 900,
        },
      ],
    },
    s,
  );
  const { orders, inventory, payments, c, store } = await placedOrder(
    request.ctx,
    options.clock,
    quote,
    s,
  );
  assert.equal(await payments.load(request.ctx, 'order', s), null);
  let o = await orders.apply(
    c('allocate', 1),
    'order',
    {
      kind: 'allocate',
      fulfillmentId: 'grant',
      lines: [{ lineId: quote.lines[0]!.id, location: null, quantity: 1 }],
    },
    s,
  );
  o = await orders.apply(
    c('grant', o.version),
    'order',
    { kind: 'dispatch', fulfillmentId: 'grant' },
    s,
  );
  assert.equal((await inventory.load(request.ctx, 'hold', s))?.state, 'consumed');
  await assert.rejects(orders.apply(c('cancel', o.version), 'order', { kind: 'cancel' }, s));
  await assert.rejects(orders.apply(c('close', o.version), 'order', { kind: 'close' }, s));
  o = await orders.apply(
    c('receive', o.version),
    'order',
    { kind: 'deliver', fulfillmentId: 'grant' },
    s,
  );
  assert.equal(
    (await orders.apply(c('close', o.version), 'order', { kind: 'close' }, s)).state,
    'closed',
  );
  assert.equal(
    (await store.read(request.ctx, null, 200, s)).items.some((e) => e.type === 'processor.claimed'),
    false,
  );
});

test('cancellation recovery requires confirmed stock release before reversing payment', async () => {
  const { ctx, clock, quote } = await fixture();
  const { orders, inventory, payments, store, c } = await placedOrder(ctx, clock, quote, s);
  const allocated = await inventory.load(ctx, 'hold', s);
  assert.ok(allocated && allocated.state === 'allocated');
  const load = store.load.bind(store);
  const originalSlices = allocated.slices;
  async function rejectMismatchedStock(action: () => Promise<unknown>, read = 1) {
    for (const change of ['missing', 'other sku', 'short quantity']) {
      let reads = 0;
      store.load = async (...args) => {
        const row = await load(...args);
        if (!row || args[1].kind !== 'reservation' || ++reads !== read) return row;
        const slices =
          change === 'missing'
            ? []
            : originalSlices
                .map((slice) => ({
                  ...slice,
                  sku: change === 'other sku' ? 'another' : slice.sku,
                  quantity: change === 'short quantity' ? 1 : slice.quantity,
                }))
                .map((slice) => ({
                  ...slice,
                  released: row.value.state === 'released' ? slice.quantity : 0,
                }));
        return { ...row, value: { ...row.value, slices } };
      };
      await assert.rejects(action(), { code: 'invalid' });
    }
    store.load = load;
  }
  const cancel = () => orders.apply(c('cancel', 1), 'order', { kind: 'cancel' }, s);
  const before = (await store.read(ctx, null, 200, s)).checkpoint;
  await rejectMismatchedStock(cancel);
  await rejectMismatchedStock(cancel, 2);
  assert.deepEqual((await store.read(ctx, before, 200, s)).items, []);
  assert.deepEqual(await inventory.load(ctx, 'hold', s), allocated);
  const pending = await cancel();
  const checkpoint = (await store.read(ctx, null, 200, s)).checkpoint;
  await rejectMismatchedStock(() => orders.resumeCancellation(ctx, 'order', s));
  store.load = async (...args) => {
    const row = await load(...args);
    if (row && args[1].kind === 'reservation')
      return { ...row, value: allocated, version: allocated.version };
    return row;
  };
  await assert.rejects(orders.resumeCancellation(ctx, 'order', s), { code: 'invalid' });
  store.load = load;
  assert.deepEqual(await orders.load(ctx, 'order', s), pending);
  assert.equal((await payments.load(ctx, 'order', s))?.state, 'authorized');
  assert.deepEqual((await store.read(ctx, checkpoint, 200, s)).items, []);
  assert.deepEqual((await store.due(ctx, { queue: 'order_cancellation' }, s)).items, [
    { kind: 'order', id: 'order' },
  ]);
  assert.equal((await orders.resumeCancellation(ctx, 'order', s)).state, 'cancelled');
  assert.equal((await payments.load(ctx, 'order', s))?.state, 'voided');
});

test('archived freight taxes require a matching shipping service and taxable charge', async () => {
  const { options, request } = basket(1);
  await using engine = new QuoteEngine(options);
  const shipped = await engine.quote(request, s);
  const freightTax = shipped.taxes.find((t) => t.lineId === 'freight')!;
  assert.ok(archiveQuote(shipped).taxes.some((t) => t.lineId === 'freight'));
  assert.throws(
    () =>
      archiveQuote({
        ...shipped,
        taxes: shipped.taxes.map((t) => (t === freightTax ? { ...t, taxClass: 'goods' } : t)),
      }),
    { code: 'invalid' },
  );

  const digital = await engine.quote(
    {
      ...request,
      service: null,
      lines: request.lines.map((l) => ({ ...l, variantId: 'download' })),
    },
    s,
  );
  const zero = money(0n, digital.currency);
  const freight = { ...digital.freight, additional: freightTax.amount };
  assert.throws(
    () =>
      archiveQuote({
        ...digital,
        freight,
        totals: totalQuote(digital.lines, freight),
        taxes: [...digital.taxes, { ...freightTax, basis: zero }],
      }),
    { code: 'invalid' },
  );

  const freeShipping = { ...shipped.freight, charge: zero };
  const freeQuote = {
    ...shipped,
    service: { ...shipped.service!, charge: zero },
    freight: freeShipping,
    totals: totalQuote(shipped.lines, freeShipping),
    taxes: shipped.taxes.map((t) => (t === freightTax ? { ...t, basis: zero } : t)),
  };
  assert.throws(() => archiveQuote(freeQuote), { code: 'invalid' });
  const untaxed = { ...freeShipping, additional: zero };
  assert.equal(
    archiveQuote({
      ...freeQuote,
      freight: untaxed,
      totals: totalQuote(shipped.lines, untaxed),
      taxes: freeQuote.taxes.map((t) => (t.lineId === 'freight' ? { ...t, amount: zero } : t)),
    }).freight.charge,
    '0',
  );
});

test('an independent warehouse dispatch blocks order dispatch and physical withdrawal', async () => {
  const { ctx, clock, quote } = await fixture();
  const { orders, inventory, payments, store, c } = await placedOrder(ctx, clock, quote, s);
  await payments.execute(c('capture', 2), { kind: 'capture', paymentId: 'order' }, s);
  const line = { lineId: quote.lines[0]!.id, location: 'west', quantity: 1 };
  const allocated = await orders.apply(
    c('pick', 1),
    'order',
    {
      kind: 'allocate',
      fulfillmentId: 'box',
      lines: [line],
    },
    s,
  );
  const hold = await inventory.load(ctx, 'hold', s);
  assert.ok(hold);
  const commit = store.commit.bind(store);
  store.commit = async (...args) => {
    if (args[1].operation.key === 'withdraw') {
      store.commit = commit;
      await inventory.settle(
        c('warehouse', hold.version),
        {
          kind: 'dispatch',
          id: 'hold',
          orderId: 'order',
          lines: [line],
        },
        s,
      );
    }
    return commit(...args);
  };
  const withdraw = () =>
    orders.apply(
      c('withdraw', allocated.version),
      'order',
      { kind: 'withdraw', fulfillmentId: 'box', lines: [line] },
      s,
    );
  await assert.rejects(withdraw(), { code: 'conflict' });
  const warehouse = await inventory.load(ctx, 'hold', s);
  assert.equal(warehouse?.slices[0]?.consumed, 1);
  const checkpoint = (await store.read(ctx, null, 200, s)).checkpoint;
  await assert.rejects(
    orders.apply(
      c('ship', allocated.version),
      'order',
      {
        kind: 'dispatch',
        fulfillmentId: 'box',
      },
      s,
    ),
    { code: 'invalid' },
  );
  await assert.rejects(withdraw(), { code: 'invalid' });
  assert.deepEqual(await orders.load(ctx, 'order', s), allocated);
  assert.deepEqual(await inventory.load(ctx, 'hold', s), warehouse);
  assert.equal((await inventory.level(ctx, { sku: 'SKU', location: 'west' }, s))?.onHand, 1);
  assert.deepEqual((await store.read(ctx, checkpoint, 200, s)).items, []);
});

test('dispatch forwarding keeps its original tenant through an asynchronous order lookup', async () => {
  const { ctx, clock, quote } = await fixture();
  const { orders, payments, store, c } = await placedOrder(ctx, clock, quote, s);
  await payments.execute(c('capture', 2), { kind: 'capture', paymentId: 'order' }, s);
  const lines = [{ lineId: quote.lines[0]!.id, location: 'west', quantity: 1 }];
  const allocated = await orders.apply(
    c('pick', 1),
    'order',
    { kind: 'allocate', fulfillmentId: 'box', lines },
    s,
  );
  const after = (await store.read(ctx, null, 200, s)).checkpoint;
  await orders.apply(
    c('ship', allocated.version),
    'order',
    { kind: 'dispatch', fulfillmentId: 'box' },
    s,
  );
  const caller = { ...ctx };
  const received: DispatchNotice[] = [];
  const worker = new DispatchExport(
    store,
    {
      load: async (...args) => {
        const order = await orders.load(...args);
        caller.tenant = id('another');
        return order;
      },
    },
    {
      recordDispatch: async (notice) => {
        received.push(notice);
      },
    },
  );
  assert.notEqual(await worker.forwardPage(caller, after, s), after);
  assert.deepEqual(received, [
    { tenant: ctx.tenant, orderId: 'order', fulfillmentId: 'box', lines },
  ]);
});

test('warehouse dispatch and delivery bind confirmations and retries to the allocated slices', async () => {
  const { ctx, clock, quote } = await fixture();
  const { orders, store, payments, inventory, c } = await placedOrder(ctx, clock, quote, s);
  const line = { lineId: quote.lines[0]!.id, location: 'west', quantity: 2 };
  await payments.execute(c('capture', 2), { kind: 'capture', paymentId: 'order' }, s);
  await orders.apply(
    c('allocate', 1),
    'order',
    { kind: 'allocate', fulfillmentId: 'box', lines: [line] },
    s,
  );
  const dispatch = (lines: readonly (typeof line)[]) =>
    orders.apply(c('dispatch', 2), 'order', { kind: 'dispatch', fulfillmentId: 'box', lines }, s);
  const stock = () =>
    inventory.level(ctx, { sku: quote.lines[0]!.sku, location: line.location }, s);
  const before = await stock();
  const allocatedAt = (await store.read(ctx, null, 100, s)).checkpoint;
  for (const wrong of [
    [{ ...line, lineId: 'unknown' }],
    [{ ...line, quantity: 1 }],
    [{ ...line, location: 'east' }],
    [],
    [line, line],
  ])
    await assert.rejects(dispatch(wrong), { code: 'invalid' });
  assert.deepEqual(await stock(), before);
  assert.deepEqual((await store.read(ctx, allocatedAt, 100, s)).items, []);
  const shipped = await dispatch([line]);
  const after = await stock();
  assert.equal(after?.onHand, before!.onHand - line.quantity);
  assert.deepEqual(await dispatch([line]), shipped);
  await assert.rejects(dispatch([{ ...line, quantity: 1 }]), { code: 'idempotency' });
  assert.deepEqual(await stock(), after);
  assert.equal(pendingDeliveryQuantities(shipped).get(line.lineId), 2);
  const deliver = (lines: readonly (typeof line)[]) =>
    orders.apply(c('confirm', 3), 'order', { kind: 'deliver', fulfillmentId: 'box', lines }, s);
  const checkpoint = (await store.read(ctx, null, 100, s)).checkpoint;
  for (const lines of [
    [],
    [line, line],
    [{ ...line, quantity: 1 }],
    [{ ...line, location: 'east' }],
  ])
    await assert.rejects(deliver(lines), { code: 'invalid' });
  assert.deepEqual((await store.read(ctx, checkpoint, 100, s)).items, []);
  const confirmed = await deliver([line]);
  assert.equal(pendingDeliveryQuantities(confirmed).get(line.lineId), 0);
  assert.deepEqual(await deliver([line]), confirmed);
  await assert.rejects(deliver([{ ...line, quantity: 1 }]), { code: 'idempotency' });
  const lookup = store.receipt.bind(store);
  store.receipt = async (...args) => {
    const receipt = await lookup(...args);
    return (
      receipt && {
        ...receipt,
        result: {
          ...confirmed,
          fulfillments: [{ ...confirmed.fulfillments[0]!, lines: [{ ...line, location: 'east' }] }],
        },
      }
    );
  };
  await assert.rejects(deliver([line]), { code: 'invalid' });
});

test('allocation and dispatch verify the purchased SKU on every reservation read', async () => {
  const { ctx, clock, quote } = await fixture();
  const { orders, inventory, payments, store, c } = await placedOrder(ctx, clock, quote, s);
  const purchased = quote.lines[0]!;
  const other = { sku: 'substitute', location: 'west' };
  const original = { ...other, sku: purchased.sku };
  const line = { lineId: purchased.id, location: 'west', quantity: 1 };
  await inventory.adjust(c('seed', 0), other, 1, s);
  await inventory.reserve(
    c('hold', 0),
    {
      id: 'other_hold',
      checkoutId: 'other_checkout',
      lines: [{ ...line, ...other, kind: 'physical' }],
    },
    s,
  );
  await inventory.settle(
    c('allocate', 1),
    { kind: 'allocate', id: 'other_hold', checkoutId: 'other_checkout', orderId: 'other_order' },
    s,
  );
  await payments.execute(c('capture', 2), { kind: 'capture', paymentId: 'order' }, s);
  const reservation = await inventory.load(ctx, 'hold', s);
  assert.ok(reservation);
  const wrongSlices = reservation.slices.map((slice) => ({ ...slice, sku: other.sku }));
  const load = store.load.bind(store);
  async function substituteOn(read: number, apply: () => Promise<unknown>) {
    let reads = 0;
    const before = (await store.read(ctx, null, 200, s)).checkpoint;
    store.load = async (...args) => {
      const row = await load(...args);
      return row && args[1].kind === 'reservation' && args[1].id === 'hold' && ++reads === read
        ? { ...row, value: { ...row.value, slices: wrongSlices } }
        : row;
    };
    try {
      await assert.rejects(apply(), { code: 'invalid' });
    } finally {
      store.load = load;
    }
    assert.deepEqual((await store.read(ctx, before, 200, s)).items, []);
  }
  const allocate = () =>
    orders.apply(
      c('pick', 1),
      'order',
      { kind: 'allocate', fulfillmentId: 'box', lines: [line] },
      s,
    );
  await substituteOn(1, allocate);
  await allocate();
  const dispatch = () =>
    orders.apply(
      c('ship', 2),
      'order',
      { kind: 'dispatch', fulfillmentId: 'box', lines: [line] },
      s,
    );
  await substituteOn(1, dispatch);
  await substituteOn(2, dispatch);
  assert.equal((await inventory.level(ctx, original, s))?.onHand, 2);
  assert.equal((await inventory.level(ctx, other, s))?.allocated, 1);
  await dispatch();
  assert.equal((await inventory.level(ctx, original, s))?.onHand, 1);
  assert.equal((await inventory.level(ctx, other, s))?.allocated, 1);
});
