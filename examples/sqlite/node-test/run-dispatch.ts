import { DatabaseSync } from 'node:sqlite';
import { MemoryPaymentProcessor } from '@commerce-primitives/payment/testing';
import { SystemClock } from '@commerce-primitives/util';
import { checkoutServices } from '../../checkout/purchase.ts';
import { DispatchExport } from '../../post-purchase/dispatch-export.ts';
import { basketWithClock } from '../../quotes/basket.ts';
import { exportDispatchPage, SqliteShipmentReceiver } from '../dispatch-export.ts';
import { SqliteCommerceStore } from '../sqlite-store.ts';

const [source, progressFile, receiverFile, mode] = process.argv.slice(2);
if (!source || !progressFile || !receiverFile) throw new TypeError('Missing database paths');
await using clock = new SystemClock();
await using store = new SqliteCommerceStore(source);
await using processor = new MemoryPaymentProcessor(clock);
const { options, request } = basketWithClock(1, clock, Number.MAX_SAFE_INTEGER);
const services = checkoutServices(options, store, processor);
const progress = new DatabaseSync(progressFile);
const erp = new DatabaseSync(receiverFile);
try {
  const receiver = new SqliteShipmentReceiver(erp);
  let deliveries = 0;
  const worker = new DispatchExport(store, services.orders, {
    recordDispatch: async (notice, signal) => {
      await receiver.recordDispatch(notice, signal);
      deliveries++;
      if (mode === 'crash') process.exit(75);
    },
  });
  const checkpoint = await exportDispatchPage(
    progress,
    worker,
    request.ctx,
    new AbortController().signal,
  );
  console.log(JSON.stringify({ deliveries, checkpoint }));
} finally {
  erp.close();
  progress.close();
  await Promise.all(Object.values(services).map((service) => service.close()));
}
