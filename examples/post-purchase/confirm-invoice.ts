import {
  type CommerceStore,
  checkedVersion,
  commandDigest,
  type Guard,
  IdempotencyConflictError,
  type Mutation,
  mergeMutations,
  runCommand,
  writeEntity,
} from '@commerce-primitives/events';
import { decodeMoney, encodeMoney, type WireMoney } from '@commerce-primitives/money';
import {
  boundedList,
  type Context,
  context,
  fields,
  id,
  identifier,
  natural,
  requireValid,
} from '@commerce-primitives/util';
import { purchaseShipmentId, verifiedShipmentLines } from './dispatch-on-account.ts';

type InvoiceConfirmation = Readonly<{
  invoiceId: string;
  orderId: string;
  fulfillmentIds: readonly string[];
  total: WireMoney;
}>;

function object(value: unknown): Record<string, unknown> {
  requireValid(value !== null && typeof value === 'object' && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function minor(value: unknown, currency: string): bigint {
  requireValid(typeof value === 'string');
  const amount = decodeMoney({ minor: value, currency }).minor;
  requireValid(amount >= 0n);
  return amount;
}

function shipmentClaim(orderId: string, fulfillmentId: string, signal: AbortSignal) {
  return purchaseShipmentId(orderId, fulfillmentId, signal).then((id) => ({
    kind: 'invoiced_shipment',
    id,
  }));
}

export async function confirmInvoice(
  store: CommerceStore,
  scope: Context,
  issuer: string,
  input: InvoiceConfirmation,
  signal: AbortSignal,
): Promise<void> {
  const ctx = Object.freeze(context(scope));
  fields(input, ['invoiceId', 'orderId', 'fulfillmentIds', 'total']);
  const invoiceId = identifier(input.invoiceId);
  const orderId = identifier(input.orderId);
  const fulfillmentIds = boundedList(input.fulfillmentIds, 100).map(identifier).sort();
  requireValid(fulfillmentIds.length > 0 && new Set(fulfillmentIds).size === fulfillmentIds.length);
  const invoice = {
    issuer: identifier(issuer),
    invoiceId,
    orderId,
    fulfillmentIds,
    total: { ...encodeMoney(decodeMoney(input.total)) },
  };
  const target = { kind: 'posted_invoice', id: await commandDigest([issuer, invoiceId], signal) };
  const digest = await commandDigest(invoice, signal);
  const orderKey = { kind: 'on_account_order', id: orderId };
  const prior = await store.load(ctx, target, signal);
  checkedVersion(prior, target);
  if (prior) {
    const { digest: savedDigest, ...savedInvoice } = prior.value;
    requireValid(
      savedInvoice.issuer === issuer &&
        savedInvoice.invoiceId === invoiceId &&
        (await commandDigest(savedInvoice, signal)) === savedDigest,
    );
    if (savedDigest !== digest) throw new IdempotencyConflictError();
    const order = await store.load(ctx, orderKey, signal);
    checkedVersion(order, orderKey);
    requireValid(
      order && order.value.orderId === orderId && object(order.value.quote).tenant === ctx.tenant,
    );
    if (order.value.postedInvoice !== target.id) {
      for (const fulfillmentId of fulfillmentIds) {
        const key = await shipmentClaim(orderId, fulfillmentId, signal);
        const claim = await store.load(ctx, key, signal);
        checkedVersion(claim, key);
        requireValid(claim?.value.invoice === target.id);
      }
    }
    return;
  }
  await runCommand(
    store,
    { ctx, key: id('confirm'), expected: 0 },
    target,
    { digest },
    async (active) => {
      const order = await store.load(ctx, orderKey, active);
      checkedVersion(order, orderKey);
      requireValid(
        order &&
          order.value.orderId === orderId &&
          (order.value.state === undefined || order.value.state === 'placed'),
      );
      if (order.value.postedInvoice !== undefined) throw new IdempotencyConflictError();
      const quote = object(order.value.quote);
      requireValid(
        quote.tenant === ctx.tenant &&
          quote.currency === invoice.total.currency &&
          Array.isArray(quote.lines),
      );
      const billed = order.value.billedQuantities;
      requireValid(
        billed === undefined || (Array.isArray(billed) && billed.length === quote.lines.length),
      );
      const lines = boundedList<unknown>(quote.lines, 100).map((item, index) => {
        const line = object(item);
        requireValid(line.kind === 'physical');
        const quantity = natural(line.quantity, 1);
        const before = billed === undefined ? 0 : natural(billed[index], 0, quantity);
        return {
          id: identifier(line.id),
          quantity,
          before,
          after: before,
          payable:
            minor(line.net, invoice.total.currency) +
            minor(line.additional, invoice.total.currency),
        };
      });
      const byId = new Map(lines.map((line) => [line.id, line]));
      requireValid(lines.length > 0 && byId.size === lines.length);
      const shipmentGuards: Guard[] = [];
      const claims: Mutation[] = [];
      for (const fulfillmentId of fulfillmentIds) {
        const claimKey = await shipmentClaim(orderId, fulfillmentId, active);
        if (await store.load(ctx, claimKey, active)) throw new IdempotencyConflictError();
        claims.push(
          writeEntity(ctx, claimKey, 0, { invoice: target.id }, 'shipment.invoiced', {
            orderId,
            fulfillmentId,
            issuer,
            invoiceId,
          }),
        );
        const shipmentKey = { kind: 'purchase_order_shipment', id: claimKey.id };
        const shipment = await store.load(ctx, shipmentKey, active);
        checkedVersion(shipment, shipmentKey);
        requireValid(
          shipment &&
            typeof order.value.commitment === 'string' &&
            shipment.value.commitment === order.value.commitment,
        );
        const lines = await verifiedShipmentLines(shipment.value, orderId, fulfillmentId, active);
        shipmentGuards.push({ key: shipmentKey, expected: shipment.version });
        for (const line of lines) {
          const billedLine = byId.get(line.lineId);
          requireValid(billedLine && line.quantity <= billedLine.quantity - billedLine.after);
          billedLine.after += line.quantity;
        }
      }
      const complete = lines.every((line) => line.after === line.quantity);
      const freight = object(quote.freight);
      const delivery =
        minor(freight.charge, invoice.total.currency) +
        minor(freight.additional, invoice.total.currency);
      let expected = complete ? delivery : 0n;
      let payable = delivery;
      for (const { payable: amount, before, after, quantity } of lines) {
        const cumulative = (units: number) => (amount * BigInt(units)) / BigInt(quantity);
        expected += cumulative(after) - cumulative(before);
        payable += amount;
      }
      requireValid(
        String(payable) === object(quote.totals).payable &&
          String(expected) === invoice.total.minor,
      );
      return {
        result: { digest },
        change: mergeMutations(ctx, [
          {
            tenant: ctx.tenant,
            guards: shipmentGuards,
            writes: [],
            facts: [],
            due: [],
          },
          ...(complete ? [] : claims),
          writeEntity(ctx, target, 0, { ...invoice, digest }, 'invoice.confirmed', {
            issuer,
            invoiceId,
            orderId,
          }),
          writeEntity(
            ctx,
            orderKey,
            order.version,
            {
              ...order.value,
              billedQuantities: lines.map((line) => line.after),
              ...(complete && { postedInvoice: target.id }),
            },
            complete ? 'purchase_order.invoiced' : 'purchase_order.partially_invoiced',
            { issuer, invoiceId },
          ),
        ]),
      };
    },
    (result) => {
      requireValid(result.digest === digest);
      return { digest };
    },
    signal,
  );
}
