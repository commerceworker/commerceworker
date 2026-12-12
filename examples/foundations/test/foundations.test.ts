import { test } from 'node:test';
import {
  MemoryCommerceStore,
  MemoryEventReader,
  testCommerceStore,
} from '@commerceworker/events/testing';
import { ManualClock } from '@commerceworker/util/testing';

test('two service instances share one commit boundary', async () => {
  const store = new MemoryCommerceStore(new ManualClock());
  try {
    await testCommerceStore(
      async () => ({ first: store, second: store, reader: new MemoryEventReader(store) }),
      new AbortController().signal,
    );
  } finally {
    await store.close();
  }
});
