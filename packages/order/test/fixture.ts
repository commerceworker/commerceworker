import { MemoryCommerceStore } from '@commerceworker/events/testing';
import { InventoryService } from '@commerceworker/inventory';
import { currency, currencyRevision, money } from '@commerceworker/money';
import {
  archiveQuote,
  OrderService,
  type OrderServiceOptions,
  paymentComponents,
} from '@commerceworker/order';
import { type PaymentProvider, PaymentService } from '@commerceworker/payment';
import { MemoryPaymentProcessor } from '@commerceworker/payment/testing';
import { type Quote, quoteDigest } from '@commerceworker/pricing';
import { type Context, id } from '@commerceworker/util';
import { ManualClock } from '@commerceworker/util/testing';

export const s: AbortSignal = new AbortController().signal;
export const aborted: AbortSignal = AbortSignal.abort();
export const ctx: Context = { tenant: id('shop'), correlation: id('test') };
const usd = currency('USD');

export type LineSpec = Readonly<{
  id: string;
  kind?: 'physical' | 'digital';
  quantity: number;
  unit: bigint;
  discount?: bigint;
  label?: string;
}>;
export type QuoteSpec = Readonly<{
  lines: readonly LineSpec[];
  /** Freight charge; selects a shipping service. Requires a physical line. */
  freight?: bigint;
  /** Additional tax rate in basis points on every line and on freight. */
  bps?: number;
  /** Extra zero-amount discount and tax allocations. */
  padding?: number;
  expiresAt?: number;
}>;

export async function buildQuote(spec: QuoteSpec): Promise<Quote> {
  const m = (minor: bigint) => money(minor, usd);
  const bps = spec.bps ?? 0;
  const physical = spec.lines.some((l) => (l.kind ?? 'physical') === 'physical');
  const expiresAt = spec.expiresAt ?? 1000;
  const lines = spec.lines.map((l) => {
    const gross = l.unit * BigInt(l.quantity),
      discount = l.discount ?? 0n,
      net = gross - discount;
    return {
      id: l.id,
      variantId: `v${l.label ?? l.id}`,
      quantity: l.quantity,
      sku: `SKU_${l.label ?? l.id}`,
      kind: l.kind ?? 'physical',
      unit: m(l.unit),
      gross: m(gross),
      discount: m(discount),
      net: m(net),
      included: m(0n),
      additional: m(bps ? (net * BigInt(bps)) / 10000n : 0n),
    } as const;
  });
  const discounts = [
    ...lines.flatMap((l) =>
      l.discount.minor ? [{ ruleId: 'promo', lineId: l.id, amount: l.discount }] : [],
    ),
    ...Array.from({ length: spec.padding ?? 0 }, () => ({
      ruleId: 'zero',
      lineId: lines[0]!.id,
      amount: m(0n),
    })),
  ];
  const charge = physical ? (spec.freight ?? 0n) : 0n;
  const freightTax = bps && physical ? (charge * BigInt(bps)) / 10000n : 0n;
  const tax = (lineId: string, basis: bigint, amount: bigint, taxClass: string) => ({
    lineId,
    component: 'sales',
    jurisdiction: 'local',
    taxClass,
    bps,
    method: 'line' as const,
    rounding: 'floor' as const,
    inclusion: 'additional' as const,
    basis: m(basis),
    amount: m(amount),
  });
  const taxes = [
    ...(bps
      ? [
          ...lines.map((l) => tax(l.id, l.net.minor, l.additional.minor, 'goods')),
          ...(physical ? [tax('freight', charge, freightTax, 'freight')] : []),
        ]
      : []),
    ...Array.from({ length: spec.padding ?? 0 }, () => ({
      ...tax(lines[0]!.id, lines[0]!.net.minor, 0n, 'goods'),
      inclusion: 'included' as const,
    })),
  ];
  const sum = (f: (l: (typeof lines)[number]) => bigint) => lines.reduce((n, l) => n + f(l), 0n);
  const merchandise = sum((l) => l.gross.minor),
    discount = sum((l) => l.discount.minor),
    additionalTax = sum((l) => l.additional.minor) + freightTax;
  const payload = {
    schemaVersion: 1 as const,
    currencyRevision,
    minorDigits: 2,
    priceList: 'base',
    taxPolicy: 'base',
    zone: 'local',
    tenant: ctx.tenant,
    cartId: 'cart',
    cartVersion: 1,
    currency: usd,
    inputDigest: 'a'.repeat(64),
    expiresAt,
    rulesRevision: 'r1',
    priceRevision: 'p1',
    taxRevision: 't1',
    service: physical
      ? {
          id: 'ground',
          revision: 's1',
          zone: 'local',
          tenant: ctx.tenant,
          expiresAt,
          charge: m(charge),
          taxClass: 'freight',
        }
      : null,
    lines,
    discounts,
    taxes,
    freight: { charge: m(charge), included: m(0n), additional: m(freightTax) },
    totals: {
      merchandise: m(merchandise),
      discount: m(discount),
      freight: m(charge),
      includedTax: m(0n),
      additionalTax: m(additionalTax),
      payable: m(merchandise - discount + charge + additionalTax),
    },
  };
  const wire = JSON.stringify(payload, (_, v: unknown) => (typeof v === 'bigint' ? String(v) : v));
  return { ...payload, digest: await quoteDigest(wire, s) } as Quote;
}

/** Two physical lines with a discount, freight and additional taxes on each. */
export function standardQuote(): Promise<Quote> {
  return buildQuote({
    lines: [
      { id: 'A', quantity: 2, unit: 500n, discount: 100n },
      { id: 'B', quantity: 1, unit: 300n },
    ],
    freight: 50n,
    bps: 1000,
  });
}

export type Harness = Awaited<ReturnType<typeof harness>>;
export async function harness(
  quote: Quote,
  options: Partial<Omit<OrderServiceOptions, 'store' | 'inventory' | 'payments' | 'clock'>> = {},
  provider?: (processor: MemoryPaymentProcessor) => PaymentProvider,
) {
  const clock = new ManualClock(50),
    store = new MemoryCommerceStore(clock),
    inventory = new InventoryService(store, clock),
    processor = new MemoryPaymentProcessor(clock),
    payments = new PaymentService(store, provider ? provider(processor) : processor, clock);
  const deps = { store, inventory, payments, clock };
  const orders = new OrderService({ ...deps, ...options });
  const c = (name: string, expected: number) => ({ ctx, expected, key: id<'command'>(name) });
  const stock = new Map<string, number>();
  for (const l of quote.lines)
    if (l.kind === 'physical') stock.set(l.sku, (stock.get(l.sku) ?? 0) + l.quantity);
  for (const [sku, count] of stock)
    await inventory.adjust(c(`seed_${sku}`, 0), { location: 'west', sku }, count, s);
  await inventory.reserve(
    c('hold', 0),
    {
      id: 'hold',
      checkoutId: 'checkout',
      lines: quote.lines.map((l) =>
        l.kind === 'digital'
          ? { kind: 'digital', lineId: l.id, quantity: l.quantity }
          : { kind: 'physical', lineId: l.id, quantity: l.quantity, location: 'west', sku: l.sku },
      ),
    },
    s,
  );
  const components = paymentComponents(archiveQuote(quote, 1000, 16384)).map((component) => ({
    id: component.id,
    units: component.units,
    amount: money(BigInt(component.minor), usd),
  }));
  const authorize = (list = components) =>
    payments.execute(
      c('authorize', 0),
      {
        kind: 'authorize',
        paymentId: 'order',
        account: 'merchant',
        method: { tenant: ctx.tenant, account: 'merchant', vaultId: 'vm_fixture' },
        amount: quote.totals.payable,
        components: list,
      },
      s,
    );
  const placement = { checkoutId: 'checkout', reservationId: 'hold', quote };
  const place = () => orders.place(c('place', 0), 'order', placement, s);
  const capture = async () => {
    const p = await payments.load(ctx, 'order', s);
    return payments.execute(c('capture', p!.version), { kind: 'capture', paymentId: 'order' }, s);
  };
  const refund = async (refundId: string, lines: { component: string; units: number }[]) => {
    const p = await payments.load(ctx, 'order', s);
    return payments.execute(
      c(refundId, p!.version),
      { kind: 'refund', paymentId: 'order', refundId, lines },
      s,
    );
  };
  return {
    clock,
    store,
    inventory,
    processor,
    payments,
    orders,
    deps,
    c,
    components,
    authorize,
    placement,
    place,
    capture,
    refund,
  };
}
