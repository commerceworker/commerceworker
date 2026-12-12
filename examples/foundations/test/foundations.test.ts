import { test } from 'node:test';
import {
  MemoryCommerceStore,
  MemoryEventReader,
  testCommerceStore,
} from '@commerceworker/events/testing';
import { ManualClock } from '@commerceworker/util/testing';

test('two service instances share one commit boundary', async () => {
  await testCommerceStore(async (_signal, limits) => {
    const clock = new ManualClock();
    const store = new MemoryCommerceStore(clock, limits);
    return {
      first: store,
      second: store,
      reader: new MemoryEventReader(store),
      now: () => clock.now(),
      advance: (ms) => clock.advance(ms),
      advanceDuringCommit: (ms) => clock.advanceAfterNextRead(ms),
      close: (signal) => store.close(signal),
    };
  }, new AbortController().signal);
});
