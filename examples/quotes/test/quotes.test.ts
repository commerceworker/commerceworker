import assert from 'node:assert/strict';
import { test } from 'node:test';
import { currency, money } from '@commerceworker/money';
import { QuoteEngine } from '@commerceworker/pricing';
import type { TaxBucket } from '@commerceworker/tax';
import { id } from '@commerceworker/util';
import { basket } from '../basket.ts';

const signal = new AbortController().signal;
test('accepted quote reconciles tied pennies, VAT, sales tax and taxable freight', async () => {
  const { options, request } = basket();
  const engine = new QuoteEngine(options);
  const q = await engine.quote(request, signal);
  assert.deepEqual(
    q.lines.map((l) => l.discount.minor),
    [1n, 1n, 0n],
  );
  assert.equal(q.totals.includedTax.minor, 30n);
  assert.equal(q.totals.additionalTax.minor, 31n);
  assert.equal(q.totals.payable.minor, 369n);
  assert.equal(q.expiresAt, 600);
  assert.equal(q.taxes.length, 7);
  assert.ok(Object.isFrozen(q.lines[0]?.unit));
  assert.equal((await engine.quote(request, signal)).digest, q.digest);
  const changed = await engine.quote({ ...request, cartVersion: 2 }, signal);
  assert.notEqual(changed.inputDigest, q.inputDigest);
  const future = await engine.quote(
    { ...request, rules: request.rules.map((r) => ({ ...r, startsAt: 51 })) },
    signal,
  );
  assert.equal(future.expiresAt, 51);
  await engine.close(signal);
});
test('digital quote bypasses freight, maximum basket quotes and expiry is exclusive', async () => {
  const { options, request } = basket(100);
  const engine = new QuoteEngine(options);
  const digital = {
    ...request,
    service: null,
    lines: request.lines.map((l) => ({ ...l, variantId: 'download' })),
  };
  const q = await engine.quote(digital, signal);
  assert.equal(q.lines.length, 100);
  assert.equal(q.freight.charge.minor, 0n);
  assert.equal(q.expiresAt, 700);
  await assert.rejects(engine.quote({ ...digital, service: 'ground' }, signal));
  await assert.rejects(
    engine.quote({ ...request, lines: [...request.lines, request.lines[0]!] }, signal),
  );
  options.clock.advance(750);
  await assert.rejects(engine.quote(request, signal));
  await engine[Symbol.asyncDispose]();
  await assert.rejects(engine.quote(digital, signal), { code: 'closed' });
});
test('reject inconsistent provider responses and isolate raw provider errors', async () => {
  const { options, request } = basket();
  for (const prices of [
    {
      ...options.prices,
      quote: async () => {
        throw Error('secret');
      },
    },
    ...(
      [
        'tenant',
        'currency',
        'priceList',
        'variant',
        'quantity',
        'duplicate',
        'missing',
        'expired',
        'unit',
      ] as const
    ).map((kind) => ({
      quote: async (...args: Parameters<typeof options.prices.quote>) => {
        const p = await options.prices.quote(...args);
        switch (kind) {
          case 'tenant':
            return { ...p, tenant: id<'tenant'>('other') };
          case 'priceList':
            return { ...p, priceList: 'other' };
          case 'currency':
            return { ...p, currency: currency('EUR') };
          case 'expired':
            return { ...p, expiresAt: 50 };
          case 'duplicate':
            return { ...p, lines: [...p.lines, p.lines[0]!] };
          case 'missing':
            return { ...p, lines: [] };
          default:
            return {
              ...p,
              lines: p.lines.map((l) => ({
                ...l,
                ...(kind === 'quantity'
                  ? { quantity: 8 }
                  : kind === 'variant'
                    ? { variantId: 'bad' }
                    : { unit: money(-1n, p.currency) }),
              })),
            };
        }
      },
    })),
  ]) {
    await assert.rejects(
      new QuoteEngine({ ...options, prices }).quote(request, signal),
      (e) => e instanceof Error && !String(e).includes('secret'),
    );
  }
  for (const kind of [
    'basis',
    'extra',
    'total',
    'duplicate',
    'scope',
    'expired',
    'wrongComponent',
  ] as const) {
    const tax = {
      quote: async (...args: Parameters<typeof options.tax.quote>) => {
        const t = await options.tax.quote(...args);
        switch (kind) {
          case 'basis':
            return {
              ...t,
              lines: t.lines.map((l) => ({ ...l, basis: money(0n, request.currency) })),
            };
          case 'extra':
            return { ...t, lines: [...t.lines, t.lines[0]!] };
          case 'total':
            return {
              ...t,
              buckets: t.buckets.map((b) => ({
                ...b,
                total: money(2n, b.total.currency),
                amounts: [],
              })),
            };
          case 'duplicate':
            return { ...t, buckets: [...t.buckets, ...t.buckets] };
          case 'scope':
            return { ...t, tenant: id<'tenant'>('other') };
          case 'expired':
            return { ...t, expiresAt: 50 };
          case 'wrongComponent':
            return { ...t, buckets: t.buckets.map((b) => ({ ...b, taxClass: 'invalid' })) };
        }
      },
    };
    await assert.rejects(new QuoteEngine({ ...options, tax }).quote(request, signal));
  }
});
test('deadline returns even when a provider ignores the signal', async () => {
  const { options, request } = basket();
  const started = Promise.withResolvers<void>();
  const engine = new QuoteEngine({
    ...options,
    catalog: {
      variants: async () => {
        started.resolve();
        return new Promise(() => {});
      },
    },
    providerTimeoutMs: 3,
    maxConcurrent: 1,
  });
  const pending = engine.quote(request, signal);
  await started.promise;
  options.clock.advance(3);
  await assert.rejects(pending, { code: 'timeout' });
  await assert.rejects(engine.quote(request, signal), { code: 'capacity' });
  await engine.close();
});
test('seeded quotes reconcile to an independent invoice oracle', async () => {
  const { options, request } = basket(8);
  const engine = new QuoteEngine(options);
  let seed = 193;
  function draw() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  }
  for (let i = 0; i < 128; i++) {
    const fixed = draw() % 5000;
    const lines = request.lines
      .slice(0, 1 + (draw() % 8))
      .map((l) => ({ ...l, quantity: 1 + (draw() % 7) }));
    const q = await engine.quote(
      {
        ...request,
        lines,
        rules: [
          {
            kind: 'fixed',
            priority: 0,
            amount: money(BigInt(fixed), request.currency),
            id: 'sale',
            startsAt: 0,
            endsAt: 1000,
          },
        ],
      },
      signal,
    );
    const net = Math.max(0, 110 * lines.reduce((sum, l) => sum + l.quantity, 0) - fixed);
    // Goods include a 10% tax and incur a second 10% on the pre-tax base.
    const tax = Math.floor(net / 11 + 0.5);
    assert.equal(q.totals.payable.minor, BigInt(net + 10 + tax + 1), `seed=193 iteration=${i}`);
    assert.equal(
      q.lines.reduce((sum, l) => sum + l.included.minor, 0n),
      BigInt(tax),
    );
  }
  await engine.close();
});
test('quote snapshots the caller input and rejects undeclared request data', async () => {
  const { options, request } = basket(1);
  const engine = new QuoteEngine(options);
  const pending = engine.quote(request, signal);
  Object.assign(request.lines[0]!, { quantity: 2 });
  assert.equal((await pending).lines[0]?.quantity, 1);
  const excess = { ...request, credentials: 'private' };
  await assert.rejects(engine.quote(excess, signal), { code: 'invalid' });
});

test('provider receives a read-only tenant context', async () => {
  const { options, request } = basket();
  const engine = new QuoteEngine({
    ...options,
    catalog: {
      variants: async (ctx, ids, s) => {
        assert.equal(Reflect.set(ctx, 'tenant', 'other'), false);
        return options.catalog.variants(ctx, ids, s);
      },
    },
  });
  assert.equal((await engine.quote(request, signal)).tenant, request.ctx.tenant);
  await engine.close();
});

test('the quoted shipment retains the provider terms checked for this tenant', async () => {
  const { options, request } = basket(1);
  await using engine = new QuoteEngine({
    ...options,
    shipping: {
      quote: async (...args: Parameters<typeof options.shipping.quote>) => {
        const [offer] = await options.shipping.quote(...args);
        assert.ok(offer);
        let tenants = 0,
          zones = 0,
          charges = 0;
        return [
          {
            ...offer,
            get tenant() {
              return ++tenants === 1 ? offer.tenant : id<'tenant'>('other');
            },
            get zone() {
              return ++zones === 1 ? offer.zone : 'other';
            },
            get charge() {
              return ++charges === 1 ? offer.charge : money(999n, request.currency);
            },
          },
        ];
      },
    },
  });
  const quote = await engine.quote(request, signal);
  assert.equal(quote.service?.tenant, request.ctx.tenant);
  assert.equal(quote.service.zone, request.zone);
  assert.equal(quote.freight.charge.minor, 10n);
});

test('invalid promotion rules are rejected before a quote calls its catalog', async () => {
  const { options, request } = basket(1);
  let calls = 0;
  await using engine = new QuoteEngine({
    ...options,
    catalog: {
      variants: (...args: Parameters<typeof options.catalog.variants>) => {
        calls++;
        return options.catalog.variants(...args);
      },
    },
  });
  const fixed = {
    id: 'seasonal',
    kind: 'fixed' as const,
    priority: 1,
    startsAt: 100,
    endsAt: 900,
    amount: money(5n, request.currency),
  };
  await assert.rejects(
    engine.quote({ ...request, rules: [fixed, { ...fixed, startsAt: 200 }] }, signal),
    { code: 'invalid' },
  );
  assert.equal(calls, 0);
  await assert.rejects(
    engine.quote({ ...request, rules: [{ ...fixed, amount: money(5n, currency('EUR')) }] }, signal),
    { code: 'currency' },
  );
  assert.equal(calls, 0);
  const valid = await engine.quote({ ...request, rules: [fixed] }, signal);
  assert.equal(calls, 1);
  assert.equal(valid.expiresAt, 100);
  assert.equal(valid.discounts.length, 0);
});

test('quote validates the copied line quantity before requesting prices', async () => {
  const { options, request } = basket(1);
  let reads = 0,
    calls = 0;
  const line = Object.defineProperty({ ...request.lines[0]! }, 'quantity', {
    get: () => (++reads === 1 ? 1 : 10001),
  });
  await using engine = new QuoteEngine({
    ...options,
    catalog: {
      variants: (...args: Parameters<typeof options.catalog.variants>) => {
        calls++;
        return options.catalog.variants(...args);
      },
    },
  });
  await assert.rejects(engine.quote({ ...request, lines: [line] }, signal), { code: 'invalid' });
  assert.equal(reads, 0);
  assert.equal(calls, 0);
});

test('tax allocation and quote details use the same provider total throughout the quote', async () => {
  const { options, request } = basket();
  let reads = 0;
  const engine = new QuoteEngine({
    ...options,
    tax: {
      quote: async (...args) => {
        const quote = await options.tax.quote(...args);
        return {
          ...quote,
          buckets: quote.buckets.map((bucket) =>
            bucket.taxClass !== 'goods' || bucket.inclusion !== 'additional'
              ? bucket
              : {
                  ...bucket,
                  get total() {
                    return ++reads === 1
                      ? bucket.total
                      : money(bucket.total.minor * 2n, request.currency);
                  },
                },
          ),
        };
      },
    },
  });
  try {
    const q = await engine.quote(request, signal);
    assert.ok(q.taxes.every((t) => t.amount.currency === q.currency));
    assert.equal(q.totals.payable.minor, 369n);
    assert.equal(reads, 1);
  } finally {
    await engine.close(signal);
  }
});

test('a tax provider whose amounts do not match its stated rate is refused', async () => {
  const { options, request } = basket();
  const cases = {
    // Claims 10% but charges far more on the same basis.
    overcharge: (b: TaxBucket) => ({ ...b, total: money(999999n, b.total.currency) }),
    // Keeps the amount but states a lower rate.
    wrongRate: (b: TaxBucket) => ({ ...b, bps: 500 }),
    // States a zero rate while still charging.
    zeroRate: (b: TaxBucket) => ({ ...b, bps: 0 }),
    // Line amounts that sum to a consistent total but overcharge one line.
    shiftedLines: (b: TaxBucket) =>
      b.amounts
        ? b
        : {
            ...b,
            method: 'line' as const,
            amounts: b.lines.map((l, i) => ({
              id: l.id,
              amount: money(i === 0 ? b.total.minor : 0n, b.total.currency),
            })),
          },
  };
  for (const [name, tamper] of Object.entries(cases)) {
    let calls = 0;
    await using engine = new QuoteEngine({
      ...options,
      tax: {
        quote: async (...args: Parameters<typeof options.tax.quote>) => {
          calls++;
          const quote = await options.tax.quote(...args);
          return {
            ...quote,
            buckets: quote.buckets.map((b) =>
              b.taxClass === 'goods' && b.inclusion === 'additional' ? tamper(b) : b,
            ),
          };
        },
      },
    });
    await assert.rejects(engine.quote(request, signal), { code: 'invalid' }, name);
    assert.equal(calls, 1, name);
  }
  // Provider rounding that differs by one minor unit is still accepted.
  await using engine = new QuoteEngine({
    ...options,
    tax: {
      quote: async (...args: Parameters<typeof options.tax.quote>) => {
        const quote = await options.tax.quote(...args);
        return {
          ...quote,
          buckets: quote.buckets.map((b) =>
            b.taxClass === 'goods' && b.inclusion === 'additional'
              ? { ...b, total: money(b.total.minor + 1n, b.total.currency) }
              : b,
          ),
        };
      },
    },
  });
  assert.equal((await engine.quote(request, signal)).totals.payable.minor, 370n);
});
