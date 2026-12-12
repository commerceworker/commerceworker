import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { CommerceStore, JsonObject } from '@commerce-primitives/events';
import { MemoryCommerceStore } from '@commerce-primitives/events/testing';
import { InventoryService } from '@commerce-primitives/inventory';
import { MemoryPaymentProcessor } from '@commerce-primitives/payment/testing';
import { id } from '@commerce-primitives/util';
import { checkoutServices } from '../../checkout/purchase.ts';
import { cancelOnAccount } from '../../post-purchase/cancel-on-account.ts';
import { confirmInvoice } from '../../post-purchase/confirm-invoice.ts';
import { DispatchExport } from '../../post-purchase/dispatch-export.ts';
import { dispatchOnAccount } from '../../post-purchase/dispatch-on-account.ts';
import { placeOnAccount } from '../../post-purchase/place-on-account.ts';
import {
  type CreditAuthority,
  cancelCredit,
  creditRequestId,
} from '../../post-purchase/purchase-credit.ts';
import { basket } from '../../quotes/basket.ts';
import { SqliteCreditAuthority } from '../credit-authority.ts';
import { SqliteShipmentReceiver } from '../dispatch-export.ts';

for (const scenario of [
  'place',
  'partial dispatch',
  'hold expires',
  'quote expires',
  'cancel',
  'cancel at commit',
  'lost approval',
  'cancel before dispatch',
  'dispatch before cancel',
  'decline',
] as const) {
  test(`on-account PO placement: ${scenario}`, async () => {
    const { request, options } = basket(1);
    const { ctx } = request,
      { clock } = options,
      s = new AbortController().signal;
    await using store = new MemoryCommerceStore(clock, { replayMs: 2 });
    await using inventory = new InventoryService(store, clock, {
      ttlMs: scenario === 'quote expires' ? 60000 : 20,
    });
    await using processor = new MemoryPaymentProcessor(clock);
    const quoteServices = checkoutServices(options, store, processor);
    const quote = await quoteServices.quotes.quote(
      scenario === 'partial dispatch'
        ? { ...request, lines: request.lines.map((line) => ({ ...line, quantity: 3 })) }
        : request,
      s,
    );
    const terms = {
      account: 'buyer',
      purchaseOrder: 'po1',
      revision: 1,
      netDays: 30,
      quoteDigest: quote.digest,
      currency: quote.currency,
      minor: String(quote.totals.payable.minor),
    };
    const key = await creditRequestId(ctx, terms.account, terms.purchaseOrder, s);
    const c = { ctx, key: id<'command'>('seed'), expected: 0 };
    const line = quote.lines[0]!;
    await inventory.adjust(c, { sku: line.sku, location: 'west' }, line.quantity, s);
    const hold = await inventory.reserve(
      { ...c, key: id('reserve') },
      {
        id: key,
        checkoutId: key,
        lines: [
          {
            kind: 'physical',
            sku: line.sku,
            lineId: line.id,
            quantity: line.quantity,
            location: 'west',
          },
        ],
      },
      s,
    );
    const db = new DatabaseSync(':memory:');
    try {
      const erp = new SqliteCreditAuthority(db);
      const limit = scenario === 'decline' ? '0' : '10000';
      db.prepare('INSERT INTO credit_accounts VALUES (?,?,?,?,?)').run(
        ctx.tenant,
        terms.account,
        terms.currency,
        30,
        limit,
      );
      let submissions = 0;
      const credit: CreditAuthority = {
        lookup: (c, k, s) => erp.lookup(c, k, s),
        release: (c, k, d, s) => erp.release(c, k, d, s),
        reserve: async (context, k, r, signal) => {
          submissions++;
          const reply = await erp.reserve(context, k, r, signal);
          if (scenario === 'lost approval') throw Error('Lost approval');
          if (scenario === 'hold expires') clock.advance(hold.expiresAt - clock.now());
          if (scenario === 'quote expires') clock.advance(quote.expiresAt - clock.now());
          if (scenario === 'cancel') await cancelCredit(store, erp, ctx, key, s);
          return reply;
        },
      };
      let beforeCommit: ((kind: string, step: string) => Promise<void>) | undefined;
      const placementStore: CommerceStore = {
        load: store.load.bind(store),
        receipt: store.receipt.bind(store),
        due: store.due.bind(store),
        commit: async (c, change, active) => {
          if (
            scenario === 'cancel at commit' &&
            change.operation.target.kind === 'on_account_order'
          )
            await cancelCredit(store, erp, ctx, key, s);
          await beforeCommit?.(change.operation.target.kind, change.operation.key);
          return store.commit(c, change, active);
        },
      };
      const services = { store: placementStore, inventory, clock, credit };
      if (scenario === 'lost approval') {
        await assert.rejects(placeOnAccount(services, ctx, terms, quote, s), /Lost approval/);
        assert.equal(await store.load(ctx, { kind: 'on_account_order', id: key }, s), null);
      }
      const state = await placeOnAccount(services, ctx, terms, quote, s);
      const order = await store.load(ctx, { kind: 'on_account_order', id: key }, s);
      const stock = await inventory.level(ctx, { sku: line.sku, location: 'west' }, s);
      assert.equal(submissions, 1);
      assert.equal(stock?.held, 0);
      assert.equal(await store.load(ctx, { kind: 'payment', id: key }, s), null);
      const available = db.prepare('SELECT available FROM credit_accounts').get()?.available;
      if (scenario === 'cancel before dispatch' || scenario === 'dispatch before cancel') {
        assert.equal(state, 'placed');
        const send = () =>
          dispatchOnAccount(
            services,
            ctx,
            key,
            'first',
            [{ lineId: line.id, location: 'west', quantity: 1 }],
            s,
          );
        const cancel = () => cancelOnAccount(services, ctx, key, s);
        const queue = { queue: 'purchase_order_cancellation' };
        if (scenario === 'dispatch before cancel') {
          beforeCommit = async (_, step) => {
            if (step === 'start_cancellation') {
              beforeCommit = undefined;
              await send();
            }
          };
          await assert.rejects(cancel(), { code: 'conflict' });
          assert.equal((await erp.lookup(ctx, key, s))?.status, 'approved');
          assert.deepEqual((await store.due(ctx, queue, s)).items, []);
        } else {
          const lost = {
            ...services,
            credit: {
              release: async (...args: Parameters<CreditAuthority['release']>) => {
                await erp.release(...args);
                throw Error('Lost release acknowledgement');
              },
            },
          };
          beforeCommit = async (kind) => {
            if (kind === 'purchase_order_shipment') {
              beforeCommit = undefined;
              await assert.rejects(
                cancelOnAccount(lost, ctx, key, s),
                /Lost release acknowledgement/,
              );
            }
          };
          await assert.rejects(send(), { code: 'conflict' });
          assert.equal((await inventory.load(ctx, key, s))?.state, 'released');
          assert.equal(
            (await inventory.level(ctx, { sku: line.sku, location: 'west' }, s))?.onHand,
            line.quantity,
          );
          assert.deepEqual((await store.due(ctx, queue, s)).items, [
            { kind: 'on_account_order', id: key },
          ]);
          const load = inventory.load.bind(inventory);
          inventory.load = async (...args) => {
            const row = await load(...args);
            return row && { ...row, slices: [] };
          };
          const unexpectedRelease = async () =>
            assert.fail('Credit release requires a matching stock release');
          await assert.rejects(
            cancelOnAccount({ ...services, credit: { release: unexpectedRelease } }, ctx, key, s),
            { code: 'invalid' },
          );
          inventory.load = load;
          assert.deepEqual((await store.due(ctx, queue, s)).items, [
            { kind: 'on_account_order', id: key },
          ]);
          clock.advance(10);
          const caller = { ...ctx };
          const retry = cancelOnAccount(services, caller, key, s);
          caller.tenant = id('other');
          await retry;
          await cancel();
          assert.equal(
            (await store.load(ctx, { kind: 'on_account_order', id: key }, s))?.value.state,
            'cancelled',
          );
          assert.deepEqual((await store.due(ctx, queue, s)).items, []);
          assert.equal(db.prepare('SELECT available FROM credit_accounts').get()?.available, limit);
          await assert.rejects(send(), { code: 'invalid' });
        }
      } else if (
        scenario === 'place' ||
        scenario === 'lost approval' ||
        scenario === 'partial dispatch'
      ) {
        assert.equal(state, 'placed');
        assert.equal(order?.value.orderId, key);
        assert.deepEqual(order.value.terms, terms);
        assert.equal(stock?.allocated, line.quantity);
        assert.equal(available, String(BigInt(limit) - quote.totals.payable.minor));
        await assert.rejects(cancelCredit(store, erp, ctx, key, s), { code: 'invalid' });
        clock.advance(100000);
        if (scenario === 'place') {
          const load = placementStore.load;
          const checkpoint = (await store.read(ctx, null, 200, s)).checkpoint;
          const savedQuote = order.value.quote;
          assert.ok(savedQuote && typeof savedQuote === 'object' && !Array.isArray(savedQuote));
          const mismatches: readonly (readonly [string, JsonObject])[] = [
            ['on_account_order', { reservationId: 'other' }],
            ['on_account_order', { terms: { ...terms, netDays: 90 } }],
            ['on_account_order', { quote: { ...savedQuote, priceRevision: 'other' } }],
            ['credit_request', { placedOrder: 'other' }],
          ];
          for (const [kind, patch] of mismatches) {
            placementStore.load = async (...args) => {
              const row = await load(...args);
              return row && args[1].kind === kind
                ? { ...row, value: { ...row.value, ...patch } }
                : row;
            };
            await assert.rejects(placeOnAccount(services, ctx, terms, quote, s), {
              code: 'invalid',
            });
          }
          placementStore.load = load;
          const caller = { ...ctx };
          const replay = placeOnAccount(
            {
              ...services,
              credit: {
                ...credit,
                lookup: async () => {
                  throw Error('ERP offline');
                },
                reserve: async () => {
                  throw Error('ERP offline');
                },
              },
            },
            caller,
            terms,
            quote,
            s,
          );
          caller.tenant = id('other');
          assert.equal(await replay, 'placed');
          assert.deepEqual((await store.read(ctx, checkpoint, 200, s)).items, []);
        }
        assert.equal(await placeOnAccount(services, ctx, terms, quote, s), 'placed');
        await assert.rejects(placeOnAccount(services, ctx, { ...terms, revision: 2 }, quote, s), {
          code: 'idempotency',
        });
      } else {
        assert.equal(
          state,
          scenario === 'decline'
            ? 'declined'
            : scenario.startsWith('cancel')
              ? 'released'
              : 'expired',
        );
        assert.equal(order, null);
        assert.equal(stock?.allocated, 0);
        assert.equal(available, limit);
        assert.equal(
          (await erp.lookup(ctx, key, s))?.status,
          scenario === 'decline' ? 'declined' : 'released',
        );
      }
      if (scenario === 'partial dispatch') {
        const start = (await store.read(ctx, null, 200, s)).checkpoint;
        const slices = (quantity: number) => [{ lineId: line.id, location: 'west', quantity }];
        const send = (shipment: string, quantity: number) =>
          dispatchOnAccount(services, ctx, key, shipment, slices(quantity), s);
        await assert.rejects(
          dispatchOnAccount(
            { ...services, credit: { lookup: async () => null } },
            ctx,
            key,
            'missing-credit',
            slices(1),
            s,
          ),
          { code: 'invalid' },
        );
        const readOrder = placementStore.load;
        placementStore.load = async (...args) => {
          const row = await readOrder(...args);
          return row && args[1].kind === 'on_account_order'
            ? {
                ...row,
                value: {
                  ...row.value,
                  quote: {
                    ...(order!.value.quote as JsonObject),
                    lines: [
                      { id: line.id, sku: 'substitute', quantity: line.quantity, kind: 'physical' },
                    ],
                  },
                },
              }
            : row;
        };
        await assert.rejects(send('first', 1), { code: 'invalid' });
        await assert.rejects(cancelOnAccount(services, ctx, key, s), { code: 'invalid' });
        placementStore.load = readOrder;
        assert.equal((await erp.lookup(ctx, key, s))?.status, 'approved');
        assert.deepEqual((await store.read(ctx, start, 200, s)).items, []);
        await send('first', 1);
        await assert.rejects(cancelOnAccount(services, ctx, key, s), { code: 'invalid' });
        await assert.rejects(send('oversized', 3), { code: 'invalid' });
        const competing = ['second', 'other'];
        const results = await Promise.allSettled(competing.map((name) => send(name, 2)));
        assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
        const last = competing[results.findIndex((r) => r.status === 'fulfilled')]!;
        clock.advance(10);
        const loadShipment = placementStore.load;
        const beforeReplay = (await store.read(ctx, null, 200, s)).checkpoint;
        const changes: readonly JsonObject[] = [
          { lines: slices(2) },
          { commitment: '0'.repeat(64) },
        ];
        for (const patch of changes) {
          placementStore.load = async (...args) => {
            const row = await loadShipment(...args);
            return row && args[1].kind === 'purchase_order_shipment'
              ? { ...row, value: { ...row.value, ...patch } }
              : row;
          };
          await assert.rejects(send('first', 1), { code: 'invalid' });
        }
        placementStore.load = loadShipment;
        const dispatchContext = { ...ctx };
        const dispatchRetry = dispatchOnAccount(
          {
            ...services,
            credit: {
              lookup: async () => {
                throw Error('ERP offline');
              },
            },
          },
          dispatchContext,
          key,
          'first',
          slices(1),
          s,
        );
        dispatchContext.tenant = id('other');
        await dispatchRetry;
        await send(last, 2);
        assert.deepEqual((await store.read(ctx, beforeReplay, 200, s)).items, []);
        await assert.rejects(send('first', 2), { code: 'idempotency' });
        const stock = await inventory.level(ctx, { location: 'west', sku: line.sku }, s);
        assert.equal(stock?.onHand, 0);
        assert.equal(stock.allocated, 0);
        assert.equal((await inventory.load(ctx, key, s))?.state, 'consumed');
        const receiver = new SqliteShipmentReceiver(db);
        const page = await store.read(ctx, start, 200, s);
        const dispatch = page.items.find((event) => event.type === 'purchase_order.dispatched')!;
        for (const field of ['orderId', 'fulfillmentId'] as const) {
          const mismatched = { ...dispatch, payload: { ...dispatch.payload, [field]: 'another' } };
          const worker = new DispatchExport(
            { read: async () => ({ ...page, items: [mismatched] }) },
            quoteServices.orders,
            receiver,
          );
          await assert.rejects(worker.forwardPage(ctx, start, s), { code: 'invalid' });
        }
        assert.equal(
          db.prepare('SELECT COUNT(*) AS total FROM po_invoice_shipments').get()?.total,
          0,
        );
        const lost = new DispatchExport(
          store,
          quoteServices.orders,
          {
            recordDispatch: async (notice, signal) => {
              await receiver.recordDispatch(notice, signal);
              if (notice.fulfillmentId === last) throw Error('Lost shipment acknowledgement');
            },
          },
          200,
        );
        await assert.rejects(lost.forwardPage(ctx, start, s), /Lost shipment acknowledgement/);
        const worker = new DispatchExport(store, quoteServices.orders, receiver, 200);
        const checkpoint = await worker.forwardPage(ctx, start, s);
        assert.notEqual(checkpoint, start);
        assert.equal(await worker.forwardPage(ctx, checkpoint, s), checkpoint);
        const rows = db
          .prepare(
            'SELECT fulfillment_id,payload FROM po_invoice_shipments WHERE tenant=? AND order_id=? ORDER BY rowid',
          )
          .all(ctx.tenant, key);
        assert.deepEqual(
          rows.map((r) => r.fulfillment_id),
          ['first', last],
        );
        assert.deepEqual(
          rows.map((r) => JSON.parse(String(r.payload))),
          [1, 2].map((q) => ({ creditCommitment: order!.value.commitment, lines: slices(q) })),
        );
        const invoice = {
          invoiceId: 'invoice-1',
          orderId: key,
          fulfillmentIds: ['first', last],
          total: { currency: terms.currency, minor: terms.minor },
        };
        const confirm = (input: Parameters<typeof confirmInvoice>[3]) =>
          confirmInvoice(store, ctx, 'erp', input, s);
        await assert.rejects(
          confirm({ ...invoice, total: { ...invoice.total, currency: 'EUR' } }),
          { code: 'invalid' },
        );
        await assert.rejects(confirm({ ...invoice, total: { ...invoice.total, minor: '1' } }), {
          code: 'invalid',
        });
        await assert.rejects(confirm({ ...invoice, fulfillmentIds: ['first'] }), {
          code: 'invalid',
        });
        await assert.rejects(confirm({ ...invoice, fulfillmentIds: ['first', 'first'] }), {
          code: 'invalid',
        });
        await assert.rejects(confirm({ ...invoice, fulfillmentIds: ['first', 'missing'] }), {
          code: 'invalid',
        });
        const before = (await store.read(ctx, null, 200, s)).checkpoint;
        const load = store.load.bind(store);
        store.load = async (...args) => {
          const row = await load(...args);
          return row &&
            args[1].kind === 'purchase_order_shipment' &&
            row.value.fulfillmentId === 'first'
            ? { ...row, value: { ...row.value, lines: slices(3) } }
            : row;
        };
        await assert.rejects(confirm({ ...invoice, fulfillmentIds: ['first'] }), {
          code: 'invalid',
        });
        store.load = async (...args) => {
          const row = await load(...args);
          return row &&
            args[1].kind === 'purchase_order_shipment' &&
            row.value.fulfillmentId === last
            ? { ...row, version: row.version + 1 }
            : row;
        };
        await assert.rejects(confirm(invoice), { code: 'conflict' });
        store.load = load;
        assert.deepEqual((await store.read(ctx, before, 200, s)).items, []);
        await confirm(invoice);
        clock.advance(10);
        for (const kind of ['posted_invoice', 'on_account_order'] as const) {
          store.load = async (...args) => {
            const row = await load(...args);
            if (!row || args[1].kind !== kind) return row;
            const value =
              kind === 'posted_invoice'
                ? { ...row.value, total: { ...invoice.total, minor: '1' } }
                : { ...row.value, postedInvoice: 'another_invoice' };
            return { ...row, value };
          };
          await assert.rejects(confirm(invoice), { code: 'invalid' });
        }
        store.load = load;
        const caller = { ...ctx };
        const retry = confirmInvoice(
          store,
          caller,
          'erp',
          { ...invoice, fulfillmentIds: [last, 'first'] },
          s,
        );
        caller.tenant = id('another');
        await retry;
        await assert.rejects(confirm({ ...invoice, total: { ...invoice.total, minor: '1' } }), {
          code: 'idempotency',
        });
        await assert.rejects(confirm({ ...invoice, invoiceId: 'second-invoice' }), {
          code: 'idempotency',
        });
        const facts = (await store.read(ctx, before, 200, s)).items;
        assert.deepEqual(
          facts.map((event) => event.type),
          ['invoice.confirmed', 'purchase_order.invoiced'],
        );
        const posted = await store.load(ctx, facts[0]!.key, s);
        assert.deepEqual(posted?.value.total, invoice.total);
        assert.equal(
          (await store.load(ctx, { kind: 'on_account_order', id: key }, s))?.value.postedInvoice,
          posted?.key.id,
        );
        assert.equal(
          db.prepare('SELECT available FROM credit_accounts').get()?.available,
          available,
        );
      }
      assert.equal(submissions, 1);
    } finally {
      db.close();
      await Promise.all(Object.values(quoteServices).map((service) => service.close()));
    }
  });
}
