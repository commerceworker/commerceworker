import assert from 'node:assert/strict';
import { test } from 'node:test';
import { currency, money } from '@commerceworker/money';
import { selectOffer } from '@commerceworker/shipping';
import { MemoryShippingTable, testShippingProvider } from '@commerceworker/shipping/testing';
import { id, TracedOperation } from '@commerceworker/util';
import { MemoryTraceSink } from '@commerceworker/util/testing';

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
    assert.deepEqual(offers, [{ ...offer, id: 'air', service: 'air' }]);
    assert.equal(reads, 1);
  } finally {
    await table.close(signal);
  }
});

import { validateShipment } from '@commerceworker/shipping';
import { CommerceError } from '@commerceworker/util';

const usd = currency('USD');
const ground = {
  id: 'ground',
  tenant: id<'tenant'>('shop'),
  zone: 'west',
  revision: 'v1',
  expiresAt: 20,
  taxClass: 'freight',
  charge: money(10n, usd),
};

test('an offer is live strictly before its expiry', () => {
  assert.equal(selectOffer([ground], 'ground', 19).expiresAt, 20);
  assert.throws(() => selectOffer([ground], 'ground', 20), { code: 'invalid' });
  assert.throws(() => selectOffer([ground], 'ground', 21), { code: 'invalid' });
});

test('offer selection refuses duplicate, unknown and malformed offers', () => {
  assert.throws(() => selectOffer([ground, { ...ground }], 'ground', 0), { code: 'invalid' });
  assert.throws(() => selectOffer([ground], 'air', 0), { code: 'invalid' });
  const malformed: unknown[][] = [
    [null],
    [{ ...ground, expiresAt: '20' }],
    [{ ...ground, zone: 'not valid' }],
    [{ ...ground, charge: null }],
    [{ ...ground, charge: money(-1n, usd) }],
  ];
  for (const offers of malformed)
    assert.throws(
      () => selectOffer(offers as (typeof ground)[], 'ground', 0),
      (e) => e instanceof CommerceError,
    );
  for (const [offerId, at] of [
    ['', 0],
    ['ground', -1],
    ['ground', 1.5],
  ] as const)
    assert.throws(() => selectOffer([ground], offerId, at), { code: 'invalid' });
  assert.throws(() => selectOffer(null as unknown as [], 'ground', 0), { code: 'invalid' });
});

test('offer selection accepts at most the response limit', () => {
  const offers = Array.from({ length: 17 }, (_, i) => ({ ...ground, id: `o${i}` }));
  assert.equal(selectOffer(offers.slice(0, 16), 'o15', 0).id, 'o15');
  assert.throws(() => selectOffer(offers, 'o0', 0), { code: 'capacity' });
  assert.equal(selectOffer(offers, 'o16', 0, 17).id, 'o16');
});

test('validateShipment refuses malformed requests with CommerceError', () => {
  const request = {
    ctx: { tenant: id<'tenant'>('shop'), correlation: id<'correlation'>('test') },
    currency: usd,
    zone: 'west',
    service: 'ground',
    at: 0,
    lines: [{ id: 'a', quantity: 1, weightGrams: 10, net: money(5n, usd) }],
  };
  validateShipment(request);
  validateShipment({ ...request, lines: [{ ...request.lines[0]!, quantity: 9999 }] });
  for (const patch of [
    { zone: 'not valid' },
    { service: '' },
    { at: -1 },
    { ctx: null },
    { lines: [null] },
    { lines: [{ ...request.lines[0]!, quantity: 0 }] },
    { lines: [{ ...request.lines[0]!, quantity: 10000 }] },
    { lines: [{ ...request.lines[0]!, weightGrams: -1 }] },
    { lines: [request.lines[0]!, request.lines[0]!] },
  ])
    assert.throws(
      () => validateShipment({ ...request, ...patch } as typeof request),
      (e) => e instanceof CommerceError && e.code === 'invalid',
    );
  assert.throws(() => validateShipment({ ...request, currency: 'XXX' as typeof usd }), {
    code: 'currency',
  });
  const many = Array.from({ length: 101 }, (_, i) => ({ ...request.lines[0]!, id: `l${i}` }));
  validateShipment({ ...request, lines: many.slice(0, 100) });
  assert.throws(() => validateShipment({ ...request, lines: many }), { code: 'capacity' });
});

test('the shipping table returns every offer for a service in offer ID order', async () => {
  const table = new MemoryShippingTable(
    [
      { ...ground, id: 'b', service: 'ground' },
      { ...ground, id: 'a', service: 'ground' },
      { ...ground, id: 'air', service: 'air' },
    ],
    { offers: 2 },
  );
  const request = {
    ctx: { tenant: ground.tenant, correlation: id<'correlation'>('test') },
    currency: usd,
    zone: 'west',
    service: 'ground',
    at: 0,
    lines: [{ id: 'a', quantity: 1, weightGrams: 10, net: ground.charge }],
  };
  const signal = new AbortController().signal;
  try {
    const offers = await table.quote(request, signal);
    assert.deepEqual(
      offers.map((o) => o.id),
      ['a', 'b'],
    );
    assert.ok(offers.every((o) => o.service === request.service));
    await assert.rejects(table.quote({ ...request, zone: 'not valid' }, signal), {
      code: 'invalid',
    });
  } finally {
    await table.close(signal);
  }
  const small = new MemoryShippingTable(
    [
      { ...ground, id: 'a', service: 'ground' },
      { ...ground, id: 'b', service: 'ground' },
    ],
    { offers: 1 },
  );
  await assert.rejects(small.quote(request, signal), { code: 'capacity' });
  await small.close();
});
