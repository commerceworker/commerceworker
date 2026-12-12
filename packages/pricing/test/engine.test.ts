import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryCatalogReader } from '@commerceworker/catalog/testing';
import { currency, money } from '@commerceworker/money';
import {
  type FreightLine,
  normalizeQuoteRequest,
  type PricedLine,
  QuoteEngine,
  type QuoteEngineOptions,
  type QuoteRequest,
  quoteRequestDigest,
  totalQuote,
  validatePriceRequest,
} from '@commerceworker/pricing';
import { MemoryPriceBook } from '@commerceworker/pricing/testing';
import { MemoryShippingTable } from '@commerceworker/shipping/testing';
import { MemoryRateTable } from '@commerceworker/tax/testing';
import { CommerceError, type Context, id } from '@commerceworker/util';
import { ManualClock } from '@commerceworker/util/testing';

const usd = currency('USD');
const eur = currency('EUR');
const signal = new AbortController().signal;

function fixture(method: 'invoice' | 'line' = 'invoice') {
  const ctx: Context = { tenant: id('shop'), correlation: id('test') };
  const catalog = new MemoryCatalogReader([
    {
      tenant: ctx.tenant,
      id: 'book',
      sku: 'SKU',
      enabled: true,
      kind: 'physical',
      weightGrams: 200,
      taxClass: 'goods',
    },
  ]);
  const prices = new MemoryPriceBook([
    {
      tenant: ctx.tenant,
      variantId: 'book',
      priceList: 'base',
      revision: 'p1',
      minQuantity: 1,
      unit: money(100n, usd),
      expiresAt: 900,
    },
  ]);
  const shipping = new MemoryShippingTable([
    {
      id: 'ground',
      tenant: ctx.tenant,
      zone: 'local',
      revision: 's1',
      expiresAt: 900,
      charge: money(10n, usd),
      taxClass: 'freight',
    },
  ]);
  const tax = new MemoryRateTable([
    {
      tenant: ctx.tenant,
      zone: 'local',
      policy: 'base',
      revision: 't1',
      expiresAt: 900,
      rates: [
        {
          taxClass: 'goods',
          component: 'sales',
          jurisdiction: 'local',
          bps: 1000,
          inclusion: 'additional',
          method,
          rounding: 'halfEven',
        },
      ],
    },
  ]);
  const options: QuoteEngineOptions & { clock: ManualClock } = {
    catalog,
    prices,
    shipping,
    tax,
    clock: new ManualClock(50),
  };
  const request: QuoteRequest = {
    ctx,
    cartId: 'cart',
    cartVersion: 1,
    currency: usd,
    priceList: 'base',
    rulesRevision: 'r1',
    rules: [],
    zone: 'local',
    service: 'ground',
    taxPolicy: 'base',
    lines: ['a', 'b', 'c'].map((key) => ({ id: key, variantId: 'book', quantity: 1 })),
  };
  return { options, request };
}

const line: PricedLine = {
  id: 'a',
  variantId: 'book',
  quantity: 2,
  sku: 'SKU',
  kind: 'physical',
  unit: money(100n, usd),
  gross: money(200n, usd),
  discount: money(20n, usd),
  net: money(180n, usd),
  included: money(0n, usd),
  additional: money(18n, usd),
};
const freight: FreightLine = {
  charge: money(10n, usd),
  included: money(0n, usd),
  additional: money(1n, usd),
};

test('totalQuote adds discounted merchandise, freight and additional tax', () => {
  const totals = totalQuote([line], freight);
  assert.equal(totals.payable.minor, 180n + 10n + 18n + 1n);
  assert.equal(totals.includedTax.minor, 0n);
});

test('totalQuote refuses inconsistent lines, freight and currencies', () => {
  assert.throws(() => totalQuote([line], { ...freight, included: money(11n, usd) }), {
    code: 'invalid',
  });
  assert.equal(
    totalQuote([line], { ...freight, included: money(10n, usd) }).includedTax.minor,
    10n,
  );
  assert.throws(() => totalQuote([{ ...line, net: money(181n, usd) }], freight), {
    code: 'invalid',
  });
  assert.throws(() => totalQuote([{ ...line, gross: money(201n, usd) }], freight), {
    code: 'invalid',
  });
  assert.throws(() => totalQuote([{ ...line, included: money(181n, usd) }], freight), {
    code: 'invalid',
  });
  assert.throws(() => totalQuote([{ ...line, net: money(180n, eur) }], freight), {
    code: 'currency',
  });
  assert.throws(() => totalQuote([line], { ...freight, additional: money(1n, eur) }), {
    code: 'currency',
  });
  assert.throws(() => totalQuote([line, line], freight), { code: 'invalid' });
  for (const bad of [null, { ...line, quantity: 0 }, { ...line, quantity: 1.5 }])
    assert.throws(
      () => totalQuote([bad as PricedLine], freight),
      (e) => e instanceof CommerceError && e.code === 'invalid',
    );
  assert.throws(() => totalQuote([line], null as unknown as FreightLine), { code: 'invalid' });
});

test('invoice and line tax methods both reconcile to the stated rate', async () => {
  for (const method of ['invoice', 'line'] as const) {
    const { options, request } = fixture(method);
    await using engine = new QuoteEngine(options);
    const quote = await engine.quote(
      { ...request, lines: request.lines.map((l) => ({ ...l, quantity: 1 })) },
      signal,
    );
    const goods = quote.taxes.filter((t) => t.taxClass === 'goods');
    assert.equal(goods.length, 3);
    assert.ok(goods.every((t) => t.method === method && t.bps === 1000));
    assert.equal(quote.totals.additionalTax.minor, 30n);
    assert.equal(quote.totals.payable.minor, 300n + 10n + 30n);
  }
});

test('invoice tax is allocated by basis when the provider gives only a total', async () => {
  const { options, request } = fixture('invoice');
  // A five-cent fixed discount leaves 295 of net merchandise: 29.5 rounds half-even to 30.
  await using engine = new QuoteEngine(options);
  const quote = await engine.quote(
    {
      ...request,
      rules: [
        {
          id: 'sale',
          kind: 'fixed',
          priority: 0,
          amount: money(5n, usd),
          startsAt: 0,
          endsAt: 900,
        },
      ],
    },
    signal,
  );
  assert.deepEqual(
    quote.lines.map((l) => l.additional.minor),
    [10n, 10n, 10n],
  );
  assert.equal(
    quote.lines.reduce((sum, l) => sum + l.net.minor, 0n),
    295n,
  );
});

test('a provider overcharge beyond the tolerance is refused before a quote is issued', async () => {
  for (const [tolerance, extra, accepted] of [
    [undefined, 1n, true],
    [undefined, 2n, false],
    [0, 1n, false],
    [5, 5n, true],
  ] as const) {
    const { options, request } = fixture('invoice');
    await using engine = new QuoteEngine({
      ...options,
      ...(tolerance === undefined ? {} : { taxTolerance: tolerance }),
      tax: {
        quote: async (...args: Parameters<typeof options.tax.quote>) => {
          const quote = await options.tax.quote(...args);
          return {
            ...quote,
            buckets: quote.buckets.map((b) => ({
              ...b,
              total: money(b.total.minor + extra, usd),
            })),
          };
        },
      },
    });
    const pending = engine.quote(request, signal);
    if (accepted) assert.equal((await pending).totals.additionalTax.minor, 30n + extra);
    else await assert.rejects(pending, { code: 'invalid' });
  }
  assert.throws(() => new QuoteEngine({ ...fixture().options, taxTolerance: 101 }), RangeError);
  assert.throws(() => new QuoteEngine({ ...fixture().options, taxTolerance: -1 }), RangeError);
});

test('an offer for another zone or currency is refused', async () => {
  const { options, request } = fixture();
  for (const patch of [{ zone: 'other' }, { charge: money(10n, eur) }]) {
    await using engine = new QuoteEngine({
      ...options,
      shipping: {
        quote: async (...args: Parameters<typeof options.shipping.quote>) =>
          (await options.shipping.quote(...args)).map((o) => ({ ...o, ...patch })),
      },
    });
    await assert.rejects(engine.quote(request, signal), (e) => e instanceof CommerceError);
  }
  const { options: o2 } = fixture();
  await using engine = new QuoteEngine({
    ...o2,
    shipping: {
      quote: async (...args: Parameters<typeof o2.shipping.quote>) =>
        (await o2.shipping.quote(...args)).map((o) => ({ ...o, charge: money(10n, eur) })),
    },
  });
  await assert.rejects(engine.quote(request, signal), { code: 'currency' });
});

test('an abort after each provider call stops the quote', async () => {
  for (const stage of ['catalog', 'prices', 'shipping', 'tax'] as const) {
    const { options, request } = fixture();
    const controller = new AbortController();
    const after =
      <A extends unknown[], R>(name: typeof stage, call: (...args: A) => Promise<R>) =>
      async (...args: A): Promise<R> => {
        const result = await call(...args);
        if (name === stage) controller.abort();
        return result;
      };
    await using engine = new QuoteEngine({
      ...options,
      catalog: { variants: after('catalog', options.catalog.variants.bind(options.catalog)) },
      prices: { quote: after('prices', options.prices.quote.bind(options.prices)) },
      shipping: { quote: after('shipping', options.shipping.quote.bind(options.shipping)) },
      tax: { quote: after('tax', options.tax.quote.bind(options.tax)) },
    });
    await assert.rejects(engine.quote(request, controller.signal), { code: 'aborted' }, stage);
  }
});

test('line, quantity and rule limits accept the boundary and refuse one more', async () => {
  const { options, request } = fixture();
  await using engine = new QuoteEngine({ ...options, maxLines: 2, maxQuantity: 5, maxRules: 1 });
  const two = request.lines.slice(0, 2);
  await engine.quote({ ...request, lines: two }, signal);
  await assert.rejects(engine.quote(request, signal), { code: 'capacity' });
  await engine.quote({ ...request, lines: [{ ...two[0]!, quantity: 5 }] }, signal);
  await assert.rejects(engine.quote({ ...request, lines: [{ ...two[0]!, quantity: 6 }] }, signal), {
    code: 'invalid',
  });
  const rule = {
    id: 'sale',
    kind: 'fixed' as const,
    priority: 0,
    amount: money(1n, usd),
    startsAt: 0,
    endsAt: 900,
  };
  await engine.quote({ ...request, lines: two, rules: [rule] }, signal);
  await assert.rejects(
    engine.quote({ ...request, lines: two, rules: [rule, { ...rule, id: 'other' }] }, signal),
    { code: 'capacity' },
  );
  assert.throws(() => new QuoteEngine({ ...options, maxLines: 0 }), RangeError);
  assert.throws(() => new QuoteEngine({ ...options, maxLines: 10001 }), RangeError);
});

test('malformed request input is refused with CommerceError, never TypeError', async () => {
  const { options, request } = fixture();
  await using engine = new QuoteEngine(options);
  const malformed: unknown[] = [
    null,
    { ...request, cartId: 'not valid' },
    { ...request, cartVersion: 0 },
    { ...request, zone: 7 },
    { ...request, lines: [null] },
    { ...request, lines: [{ id: 'a', variantId: 'book', quantity: 1.5 }] },
    { ...request, rules: [null] },
    {
      ...request,
      rules: [{ id: 'x', kind: 'percentage', priority: -1, startsAt: 0, endsAt: 1, bps: 1 }],
    },
  ];
  for (const input of malformed) {
    await assert.rejects(engine.quote(input as QuoteRequest, signal), { code: 'invalid' });
    await assert.rejects(quoteRequestDigest(input as QuoteRequest, signal), { code: 'invalid' });
    assert.throws(
      () => normalizeQuoteRequest(input as QuoteRequest, 100, 32, 9999),
      (e) => e instanceof CommerceError && e.code === 'invalid',
    );
  }
});

test('catalog refusals keep their error class', async () => {
  const { VariantNotFoundError, VariantUnavailableError } = await import('@commerceworker/catalog');
  const { options, request } = fixture();
  await using engine = new QuoteEngine(options);
  await assert.rejects(
    engine.quote({ ...request, lines: [{ id: 'a', variantId: 'missing', quantity: 1 }] }, signal),
    (e) => e instanceof VariantNotFoundError && e.code === 'invalid',
  );
  await using disabled = new QuoteEngine({
    ...options,
    catalog: {
      variants: async (...args: Parameters<typeof options.catalog.variants>) =>
        (await options.catalog.variants(...args)).map((v) => ({ ...v, enabled: false })),
    },
  });
  await assert.rejects(
    disabled.quote(request, signal),
    (e) => e instanceof VariantUnavailableError && e.code === 'invalid',
  );
  await using foreign = new QuoteEngine({
    ...options,
    catalog: {
      variants: async (...args: Parameters<typeof options.catalog.variants>) =>
        (await options.catalog.variants(...args)).map((v) => ({ ...v, tenant: id('other') })),
    },
  });
  await assert.rejects(foreign.quote(request, signal), { code: 'invalid' });
});

test('tax quotes bind zone and service to the request', async () => {
  for (const patch of [{ zone: 'elsewhere' }, { service: null }]) {
    const { options, request } = fixture();
    await using engine = new QuoteEngine({
      ...options,
      tax: {
        quote: async (...args) => ({
          ...(await options.tax.quote(...args)),
          ...patch,
        }),
      },
    });
    await assert.rejects(engine.quote(request, signal), { code: 'invalid' });
  }
});
test('one tax component can charge different rates on disjoint lines', async () => {
  for (const overlap of [false, true]) {
    const { options, request } = fixture();
    await using engine = new QuoteEngine({
      ...options,
      tax: {
        quote: async (...args) => {
          const quote = await options.tax.quote(...args);
          const bucket = quote.buckets[0]!;
          return {
            ...quote,
            buckets: [
              { ...bucket, lines: bucket.lines.slice(0, 1), total: money(10n, usd) },
              {
                ...bucket,
                bps: 2000,
                lines: bucket.lines.slice(overlap ? 0 : 1),
                total: money(overlap ? 60n : 40n, usd),
              },
            ],
          };
        },
      },
    });
    const pending = engine.quote(request, signal);
    if (overlap) await assert.rejects(pending, { code: 'invalid' });
    else assert.equal((await pending).totals.additionalTax.minor, 50n);
  }
});

test('a price request in a fund, settlement or accounting currency is refused', () => {
  const request = {
    ctx: { tenant: 'shop', correlation: 'c' },
    priceList: 'retail',
    at: 0,
    lines: [{ id: 'a', variantId: 'v', quantity: 1 }],
  };
  validatePriceRequest({ ...request, currency: 'USD' } as never);
  for (const code of ['CLF', 'BOV', 'XAD'])
    assert.throws(() => validatePriceRequest({ ...request, currency: code } as never), {
      code: 'currency',
    });
});

test('a request can choose among several offers for its service', async () => {
  const { options, request } = fixture();
  const rate = {
    tenant: request.ctx.tenant,
    zone: 'local',
    revision: 's1',
    expiresAt: 900,
    taxClass: 'freight',
  };
  const shipping = new MemoryShippingTable([
    { ...rate, id: 'ground', charge: money(10n, usd) },
    { ...rate, id: 'ground-saver', service: 'ground', charge: money(5n, usd) },
  ]);
  await using engine = new QuoteEngine({ ...options, shipping });
  const standard = await engine.quote(request, signal);
  assert.equal(standard.service?.id, 'ground');
  assert.equal(standard.freight.charge.minor, 10n);
  const saver = await engine.quote({ ...request, offer: 'ground-saver' }, signal);
  assert.equal(saver.service?.id, 'ground-saver');
  assert.equal(saver.freight.charge.minor, 5n);
  // Naming the default offer is the same request as omitting it.
  assert.equal(
    await quoteRequestDigest({ ...request, offer: 'ground' }, signal),
    await quoteRequestDigest(request, signal),
  );
  assert.notEqual(
    await quoteRequestDigest({ ...request, offer: 'ground-saver' }, signal),
    await quoteRequestDigest(request, signal),
  );
  assert.equal(
    saver.inputDigest,
    await quoteRequestDigest({ ...request, offer: 'ground-saver' }, signal),
  );
  await assert.rejects(engine.quote({ ...request, offer: 'air' }, signal), { code: 'invalid' });
  await assert.rejects(engine.quote({ ...request, service: null, offer: 'ground' }, signal), {
    code: 'invalid',
  });
});

test('a selected offer must belong to the requested service', async () => {
  const { options, request } = fixture();
  await using engine = new QuoteEngine({
    ...options,
    shipping: {
      quote: async (...args) =>
        (await options.shipping.quote(...args)).map((o) => ({ ...o, service: 'air' })),
    },
  });
  await assert.rejects(engine.quote(request, signal), { code: 'invalid' });
});
