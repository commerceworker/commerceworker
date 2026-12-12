import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  testCreditAuthority,
  testShipmentReceiver,
} from '../../post-purchase/testing/adapter-contracts.ts';
import { SqliteCreditAuthority } from '../credit-authority.ts';
import { SqliteShipmentReceiver } from '../dispatch-export.ts';

test('SQLite credit and shipment adapters pass the integration contracts', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const credit = new SqliteCreditAuthority(db);
  db.prepare('INSERT INTO credit_accounts VALUES (?,?,?,?,?)').run(
    'shop',
    'buyer',
    'USD',
    30,
    '100',
  );
  const s = new AbortController().signal;
  await testCreditAuthority(credit, s);
  await testShipmentReceiver(new SqliteShipmentReceiver(db), s);
});
