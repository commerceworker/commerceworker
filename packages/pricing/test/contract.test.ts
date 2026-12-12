import assert from 'node:assert/strict';
import { test } from 'node:test';
import { currency, money } from '@commerce-primitives/money';
import { MemoryPriceBook, testPricingProvider } from '@commerce-primitives/pricing/testing';
import { id, TracedOperation } from '@commerce-primitives/util';
import { MemoryTraceSink } from '@commerce-primitives/util/testing';

test('memory and traced implementations pass the same contract', async () => {
  for (const wrapped of [false, true])
    await testPricingProvider((rows) => {
      const memory = new MemoryPriceBook(rows);
      if (!wrapped) return memory;
      type Args = Parameters<typeof memory.quote>;
      const trace = new TracedOperation(
        { run: (args: Args, signal: AbortSignal) => memory.quote(args[0], signal) },
        new MemoryTraceSink(),
      );
      return { quote: (...args: Args) => trace.run(args, args[1]) };
    }, new AbortController().signal);
});

test('bulk pricing uses the validated quantity and the stored tier threshold', async () => {
  const ctx = { tenant: id<'tenant'>('shop'), correlation: id<'correlation'>('test') };
  const code = currency('USD');
  const retail = {
    tenant: ctx.tenant,
    priceList: 'retail',
    revision: 'r1',
    variantId: 'book',
    unit: money(100n, code),
    minQuantity: 1,
    expiresAt: 20,
  };
  let thresholdReads = 0;
  const book = new MemoryPriceBook([
    retail,
    {
      ...retail,
      get minQuantity() {
        return ++thresholdReads === 1 ? 10 : 1;
      },
      unit: money(50n, code),
      expiresAt: 15,
    },
  ]);
  const signal = new AbortController().signal;
  const request = { ctx, currency: code, priceList: 'retail', at: 0 };
  const line = { id: 'line', variantId: 'book' };
  try {
    const bulk = await book.quote({ ...request, lines: [{ ...line, quantity: 10 }] }, signal);
    assert.equal(bulk.lines[0]?.unit.minor, 50n);
    assert.equal(bulk.expiresAt, 15);
    let quantityReads = 0;
    const single = await book.quote(
      {
        ...request,
        lines: [
          {
            ...line,
            get quantity() {
              return ++quantityReads === 1 ? 1 : 10;
            },
          },
        ],
      },
      signal,
    );
    assert.deepEqual(single.lines, [{ ...line, quantity: 1, unit: retail.unit }]);
    assert.equal(single.expiresAt, 20);
    assert.equal(quantityReads, 1);
    assert.equal(thresholdReads, 1);
  } finally {
    await book.close(signal);
  }
});
