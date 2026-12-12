import { CommerceError } from '@commerce-primitives/util';
export class InventoryBusyError extends CommerceError {
  readonly reservationId: string;
  constructor(reservationId: string) {
    super('transient');
    this.reservationId = reservationId;
  }
}
