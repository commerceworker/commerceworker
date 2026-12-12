import {
  type Command,
  type CommerceStore,
  encodeCanonicalJson,
  type Prepared,
} from '@commerceworker/events';
import {
  type InventoryService,
  type Reservation,
  type Settlement,
  storedSettlement,
} from '@commerceworker/inventory';
import { type Clock, checkAbort, requireValid } from '@commerceworker/util';

/** Rebuilds the authorized mutation from the caller's snapshots before composing it. */
export async function verifiedSettlement(
  store: CommerceStore,
  inventory: Pick<InventoryService, 'prepareSettlement'>,
  clock: Clock,
  c: Command,
  a: Settlement,
  s: AbortSignal,
  before: Reservation,
): Promise<Prepared<Reservation>> {
  checkAbort(s);
  const prepared = await inventory.prepareSettlement(
    structuredClone(c),
    structuredClone(a),
    s,
    structuredClone(before),
  );
  const bounds = { items: 65536, bytes: 16777216 };
  const provided = encodeCanonicalJson(prepared, bounds);
  const expected = await storedSettlement(store, c.ctx, a, clock, s, c.expected);
  requireValid(provided === encodeCanonicalJson(expected, bounds));
  return expected;
}
