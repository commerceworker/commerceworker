import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { CommerceStore } from '@commerce-primitives/events';
import { InventoryService } from '@commerce-primitives/inventory';
import { MemoryPaymentProcessor } from '@commerce-primitives/payment/testing';
import { id, SystemClock } from '@commerce-primitives/util';
import { checkoutServices } from '../../checkout/purchase.ts';
import { confirmInvoice } from '../../post-purchase/confirm-invoice.ts';
import { dispatchOnAccount } from '../../post-purchase/dispatch-on-account.ts';
import { placeOnAccount } from '../../post-purchase/place-on-account.ts';
import { creditRequestId } from '../../post-purchase/purchase-credit.ts';
import { basketWithClock } from '../../quotes/basket.ts';
import { SqliteCreditAuthority } from '../credit-authority.ts';
import { SqliteCommerceStore } from '../sqlite-store.ts';

test('two partial invoices reconcile after reopening the commerce database', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'partial-invoice-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'shop.sqlite');
  const signal = new AbortController().signal;
  await using clock = new SystemClock();
  const { options, request } = basketWithClock(1, clock, Number.MAX_SAFE_INTEGER);
  const { ctx } = request;
  await using initial = new SqliteCommerceStore(file);
  await using processor = new MemoryPaymentProcessor(clock);
  const services = checkoutServices(options, initial, processor);
  const { quotes } = services;
  const quote = await quotes.quote(
    {
      ...request,
      lines: [{ ...request.lines[0]!, quantity: 2 }],
      rules: [
        {
          id: 'discount',
          priority: 1,
          kind: 'fixed',
          amount: { minor: 1n, currency: request.currency },
          startsAt: 0,
          endsAt: Number.MAX_SAFE_INTEGER,
        },
      ],
    },
    signal,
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
  assert.equal(terms.minor, '250');
  const orderId = await creditRequestId(ctx, terms.account, terms.purchaseOrder, signal);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const credit = new SqliteCreditAuthority(db);
  db.prepare('INSERT INTO credit_accounts VALUES (?,?,?,?,?)').run(
    ctx.tenant,
    terms.account,
    terms.currency,
    30,
    '1000',
  );
  const stock = { location: 'west', sku: quote.lines[0]!.sku };
  const slice = { location: stock.location, lineId: quote.lines[0]!.id, quantity: 1 };
  const first = {
    orderId,
    invoiceId: 'bill-1',
    fulfillmentIds: ['first'],
    total: { currency: terms.currency, minor: '119' },
  };
  const competing = { ...first, invoiceId: 'bill-2' };
  const orderKey = { kind: 'on_account_order', id: orderId };
  {
    const store = initial;
    const { inventory } = services;
    const placement = { store, inventory, clock, credit };
    await inventory.adjust({ ctx, expected: 0, key: id('receive') }, stock, 2, signal);
    await inventory.reserve(
      { ctx, expected: 0, key: id('reserve') },
      {
        id: orderId,
        checkoutId: orderId,
        lines: [{ ...stock, ...slice, kind: 'physical', quantity: 2 }],
      },
      signal,
    );
    assert.equal(await placeOnAccount(placement, ctx, terms, quote, signal), 'placed');
    await dispatchOnAccount(placement, ctx, orderId, 'first', [slice], signal);
    await using otherWriter = new SqliteCommerceStore(file);
    // Commit the winning invoice after the competing writer has prepared its change.
    let attempted: Parameters<CommerceStore['commit']>[1] | undefined;
    const competingStore: CommerceStore = {
      load: store.load.bind(store),
      receipt: store.receipt.bind(store),
      due: store.due.bind(store),
      commit: async (scope, change, active) => {
        await confirmInvoice(otherWriter, ctx, 'erp', first, active);
        attempted = change;
        return store.commit(scope, change, active);
      },
    };
    await assert.rejects(confirmInvoice(competingStore, ctx, 'erp', competing, signal), {
      code: 'conflict',
    });
    assert.ok(attempted);
    assert.equal(await store.load(ctx, attempted.operation.target, signal), null);
    assert.equal(await store.receipt(ctx, attempted.operation, signal), null);
  }
  await Promise.all(Object.values(services).map((service) => service.close()));
  await initial.close();
  await using store = new SqliteCommerceStore(file);
  await using inventory = new InventoryService(store, clock);
  const confirm = (invoice: typeof first) => confirmInvoice(store, ctx, 'erp', invoice, signal);
  const partial = await store.load(ctx, orderKey, signal);
  assert.deepEqual(partial?.value.billedQuantities, [1]);
  assert.equal(partial.value.postedInvoice, undefined);
  await confirm(first);
  await assert.rejects(confirm(competing), { code: 'idempotency' });
  assert.deepEqual(await store.load(ctx, orderKey, signal), partial);
  await dispatchOnAccount({ store, inventory, credit }, ctx, orderId, 'second', [slice], signal);
  const second = {
    ...competing,
    fulfillmentIds: ['second'],
    total: { ...first.total, minor: '131' },
  };
  await assert.rejects(confirm({ ...second, total: first.total }), { code: 'invalid' });
  await confirm(second);
  await confirm(first);
  await confirm(second);
  await assert.rejects(confirm({ ...second, invoiceId: 'duplicate' }), { code: 'idempotency' });
  assert.deepEqual((await store.load(ctx, orderKey, signal))?.value.billedQuantities, [2]);
  const events = (await store.read(ctx, null, 200, signal)).items;
  assert.deepEqual(
    events.filter((e) => e.type === 'invoice.confirmed').map((e) => e.payload.invoiceId),
    ['bill-1', 'bill-2'],
  );
  assert.equal(BigInt(first.total.minor) + BigInt(second.total.minor), quote.totals.payable.minor);
});
