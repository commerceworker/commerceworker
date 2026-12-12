import assert from 'node:assert/strict';
import { test } from 'node:test';
import { currency, money } from '@commerce-primitives/money';
import { selectOffer } from '@commerce-primitives/shipping';
import { MemoryShippingTable, testShippingProvider } from '@commerce-primitives/shipping/testing';
import { id, TracedOperation } from '@commerce-primitives/util';
import { MemoryTraceSink } from '@commerce-primitives/util/testing';

test('memory and traced implementations pass the same contract', async () => {
  for (const wrapped of [false, true])
    await testShippingProvider((rows) => {
      const memory = new MemoryShippingTable(rows);
      if (!wrapped) return memory;
      type Args = Parameters<typeof memory.quote>;
      const trace = new TracedOperation(
        { run: (args: Args, signal: AbortSignal) => memory.quote(args[0], signal) },
        new MemoryTraceSink(),
      );
      return { quote: (...args: Args) => trace.run(args, args[1]) };
    }, new AbortController().signal);
});

test('offer selection returns the service and expiry used to select it', () => {
  let ids = 0,
    deadlines = 0;
  const offer = {
    get id() {
      return ++ids === 1 ? 'ground' : 'other';
    },
    get expiresAt() {
      return ++deadlines === 1 ? 20 : 5;
    },
    tenant: id<'tenant'>('shop'),
    zone: 'west',
    revision: 'v1',
    taxClass: 'freight',
    charge: money(10n, currency('USD')),
  };
  const selected = selectOffer([offer], 'ground', 10);
  assert.equal(selected.id, 'ground');
  assert.equal(selected.expiresAt, 20);
});

test('shipping table matches the service and time supplied for validation', async () => {
  const tenant = id<'tenant'>('shop');
  const charge = money(10n, currency('USD'));
  const table = new MemoryShippingTable([
    {
      tenant,
      id: 'ground',
      zone: 'west',
      expiresAt: 20,
      revision: 'v1',
      taxClass: 'freight',
      charge,
    },
  ]);
  const request = {
    ctx: { tenant, correlation: id<'correlation'>('test') },
    currency: charge.currency,
    zone: 'west',
    service: 'ground',
    at: 10,
    lines: [{ id: 'a', quantity: 1, weightGrams: 10, net: charge }],
  };
  const signal = new AbortController().signal;
  try {
    let reads = 0;
    assert.deepEqual(
      await table.quote(
        {
          ...request,
          get at() {
            return ++reads === 1 ? 20 : 10;
          },
        },
        signal,
      ),
      [],
    );
    reads = 0;
    assert.deepEqual(
      await table.quote(
        {
          ...request,
          get service() {
            return ++reads === 1 ? 'air' : 'ground';
          },
        },
        signal,
      ),
      [],
    );
  } finally {
    await table.close(signal);
  }
});

test('shipping table stores the same offer identity used for uniqueness', async () => {
  const offer = {
    id: 'ground',
    tenant: id<'tenant'>('shop'),
    zone: 'west',
    revision: 'v1',
    expiresAt: 20,
    taxClass: 'freight',
    charge: money(10n, currency('USD')),
  };
  let reads = 0;
  const table = new MemoryShippingTable([
    offer,
    {
      ...offer,
      get id() {
        return ++reads === 1 ? 'air' : 'ground';
      },
    },
  ]);
  const signal = new AbortController().signal;
  try {
    const offers = await table.quote(
      {
        ctx: { tenant: offer.tenant, correlation: id('test') },
        currency: offer.charge.currency,
        zone: 'west',
        service: 'air',
        at: 0,
        lines: [{ id: 'a', quantity: 1, weightGrams: 10, net: offer.charge }],
      },
      signal,
    );
    assert.deepEqual(offers, [{ ...offer, id: 'air' }]);
    assert.equal(reads, 1);
  } finally {
    await table.close(signal);
  }
});
