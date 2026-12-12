import { fulfillmentLines } from '@commerceworker/fulfillment';
import { fields, id, identifier, requireValid } from '@commerceworker/util';
import type { DispatchNotice } from './dispatch-export.ts';
export function checkedNotice(notice: DispatchNotice): DispatchNotice {
  fields(notice, ['creditCommitment', 'tenant', 'orderId', 'fulfillmentId', 'lines']);
  const { creditCommitment } = notice,
    lines = fulfillmentLines(notice.lines, 1000);
  requireValid(
    creditCommitment === undefined ||
      (typeof creditCommitment === 'string' &&
        /^[a-f0-9]{64}$/.test(creditCommitment) &&
        lines.every((l) => l.location !== null)),
  );
  return {
    tenant: id<'tenant'>(identifier(notice.tenant)),
    orderId: identifier(notice.orderId),
    fulfillmentId: identifier(notice.fulfillmentId),
    lines,
    ...(creditCommitment === undefined ? {} : { creditCommitment }),
  };
}
