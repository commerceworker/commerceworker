import { test } from 'node:test';
import { testCreditAuthority, testShipmentReceiver } from '../testing/adapter-contracts.ts';
import { MemoryCreditAuthority } from '../testing/memory-credit-authority.ts';
import { MemoryShipmentReceiver } from '../testing/memory-shipment-receiver.ts';

test('memory credit and shipment adapters pass the integration contracts', async () => {
  await using credit = new MemoryCreditAuthority('shop', 'buyer', 'USD', '100', 30);
  await using receiver = new MemoryShipmentReceiver();
  const s = new AbortController().signal;
  await testCreditAuthority(credit, s);
  await testShipmentReceiver(receiver, s);
});
