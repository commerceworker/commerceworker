import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type Quote, quoteDigest } from '@commerceworker/pricing';
import { CommerceError } from '@commerceworker/util';
import { decodeQuotePayload, encodeQuotePayload } from '../src/quote-wire.ts';

const s = new AbortController().signal;
const wireOf = (payload: object): string =>
  JSON.stringify(payload, (_, v: unknown) => (typeof v === 'bigint' ? String(v) : v));
async function signed(payload: Record<string, unknown>): Promise<Quote> {
  return { ...payload, digest: await quoteDigest(wireOf(payload), s) } as unknown as Quote;
}
function nested(depth: number): unknown {
  let value: unknown = 'leaf';
  for (let i = 0; i < depth; i++) value = { a: value };
  return value;
}
class Money {
  readonly minor = 1n;
}

test('quote wire preserves member order, bigint minor units and the engine digest', async () => {
  const quote = await signed({ tenant: 't', totals: { payable: { minor: 1234n } }, lines: [] });
  const { wire, digest } = await encodeQuotePayload(quote, 1024, s);
  assert.equal(wire, '{"tenant":"t","totals":{"payable":{"minor":"1234"}},"lines":[]}');
  assert.equal(digest, quote.digest);
  const decoded = decodeQuotePayload(wire) as unknown as { totals: { payable: { minor: bigint } } };
  assert.equal(decoded.totals.payable.minor, 1234n);
});

test('quote wire refuses values the stored form cannot reproduce', async () => {
  const sparse: unknown[] = [1];
  sparse[2] = 2;
  const inherited = Object.create({ hidden: 1 }) as Record<string, unknown>;
  inherited.own = 1;
  const cases: readonly (readonly [string, unknown, 'invalid' | 'capacity'])[] = [
    ['float', 1.5, 'invalid'],
    ['NaN', Number.NaN, 'invalid'],
    ['Infinity', Number.POSITIVE_INFINITY, 'invalid'],
    ['negative bigint', -1n, 'invalid'],
    ['bigint at 10^24', 10n ** 24n, 'invalid'],
    ['depth 13', nested(12), 'capacity'],
    ['Date', new Date(0), 'invalid'],
    ['class instance', new Money(), 'invalid'],
    ['sparse array', sparse, 'invalid'],
    ['inherited enumerable key', inherited, 'invalid'],
    ['undefined', undefined, 'invalid'],
  ];
  for (const [name, value, code] of cases) {
    // The digest is never reached: the encoder refuses the value first.
    const quote = { value, digest: 'a'.repeat(64) } as unknown as Quote;
    await assert.rejects(
      encodeQuotePayload(quote, 4096, s),
      (error: unknown) => error instanceof CommerceError && error.code === code,
      name,
    );
  }
  // Depth 12 is the deepest accepted value.
  const deepest = await signed({ value: nested(11) });
  assert.equal((await encodeQuotePayload(deepest, 4096, s)).digest, deepest.digest);
});

test('quote wire refuses a digest the engine did not compute over the payload', async () => {
  const quote = await signed({ tenant: 't', total: 5n });
  await assert.rejects(encodeQuotePayload({ ...quote, total: 6n } as unknown as Quote, 1024, s), {
    code: 'invalid',
  });
  await assert.rejects(encodeQuotePayload({ ...quote, digest: 'A'.repeat(64) }, 1024, s), {
    code: 'invalid',
  });
});

test('quote wire budget is exact and cancellation is honored', async () => {
  const quote = await signed({ tenant: 't', note: 'é'.repeat(10) });
  const { digest: _, ...payload } = quote as unknown as Record<string, unknown>;
  const bytes = new TextEncoder().encode(wireOf(payload)).length;
  assert.equal((await encodeQuotePayload(quote, bytes, s)).digest, quote.digest);
  await assert.rejects(encodeQuotePayload(quote, bytes - 1, s), { code: 'capacity' });
  await assert.rejects(encodeQuotePayload(quote, bytes, AbortSignal.abort()), {
    code: 'aborted',
  });
});

test('decoding a corrupt stored wire is a commerce refusal', () => {
  for (const wire of ['{', '[]', 'null', '{"minor":5}', '{"minor":"-1"}', '{"minor":"01"}'])
    assert.throws(
      () => decodeQuotePayload(wire),
      (error: unknown) => error instanceof CommerceError && error.code === 'invalid',
      wire,
    );
});
