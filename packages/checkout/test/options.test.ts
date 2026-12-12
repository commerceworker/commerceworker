import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type CheckoutOptions, CheckoutService } from '@commerceworker/checkout';
import { MemoryCommerceStore } from '@commerceworker/events/testing';
import { ManualClock } from '@commerceworker/util/testing';

const never = async (): Promise<never> => {
  throw Error('unused');
};
function options(inventoryLines?: number): CheckoutOptions {
  const clock = new ManualClock();
  return {
    store: new MemoryCommerceStore(clock),
    clock,
    quotes: { quote: never },
    payments: {
      maxComponents: 10,
      retentionMs: 1000,
      reconcile: never,
      load: never,
      prepareAuthorization: never,
      prepareStopAuthorization: never,
      reverse: never,
    },
    inventory: {
      prepareReserve: never,
      prepareSettlement: never,
      load: never,
      ...(inventoryLines === undefined ? {} : { maxLines: inventoryLines }),
    },
    orders: { preparePlacement: never, checkQuote: never },
  } as unknown as CheckoutOptions;
}
async function accepts(extra: object, inventoryLines?: number): Promise<void> {
  await new CheckoutService({ ...options(inventoryLines), ...extra }).close();
}
function refuses(extra: object, error: typeof RangeError | typeof TypeError, lines?: number) {
  assert.throws(() => new CheckoutService({ ...options(lines), ...extra }), error);
}

test('checkout limits have floors, ceilings and coherent combinations', async () => {
  await accepts({});
  const bounds: readonly (readonly [string, number, number])[] = [
    ['maxRules', 1, 1000],
    ['maxSlices', 1, 1000],
    ['snapshotBytes', 1024, 1048576],
    ['ttlMs', 3600000, 86400000],
    ['pollMs', 1000, 3600000],
    ['maxPage', 1, 1000],
    ['maxRecoveryFailures', 1, 100],
    ['maxBackoffMs', 3600000, 86400000],
  ];
  for (const [name, min, max] of bounds) {
    const coherent = name === 'pollMs' ? { ttlMs: 86400000, maxBackoffMs: 86400000 } : {};
    await accepts({ ...coherent, [name]: min });
    await accepts({ ...coherent, [name]: max });
    refuses({ ...coherent, [name]: max + 1 }, RangeError);
    refuses({ ...coherent, [name]: 0.5 }, RangeError);
  }
  refuses({ pollMs: 999 }, RangeError);
  refuses({ snapshotBytes: 1023 }, RangeError);
  refuses({ ttlMs: 999 }, RangeError);
  // The poll interval fits the checkout lifetime, and the longest backoff is at least one poll.
  await accepts({ ttlMs: 60000, pollMs: 60000 });
  refuses({ ttlMs: 60000, pollMs: 60001 }, RangeError);
  refuses({ pollMs: 60000, maxBackoffMs: 59999 }, RangeError);
  // Slices and cart lines each fit a reservation when inventory declares its line limit.
  await accepts({ maxSlices: 50, cartLimits: { maxLines: 50 } }, 50);
  refuses({ maxSlices: 51, cartLimits: { maxLines: 50 } }, RangeError, 50);
  refuses({ maxSlices: 50, cartLimits: { maxLines: 51 } }, RangeError, 50);
  refuses({ cartLimits: { maxLines: 1001 } }, RangeError);
});

test('checkout options reject unknown keys and malformed dependencies', () => {
  refuses({ pollMS: 1000 }, TypeError);
  refuses({ cartLimits: { maxLine: 10 } }, TypeError);
  refuses({ cartLimits: null }, TypeError);
  refuses({ quotes: {} }, TypeError);
  refuses({ inventory: { prepareReserve: never } }, TypeError);
  assert.throws(() => new CheckoutService(null as unknown as CheckoutOptions), TypeError);
});
