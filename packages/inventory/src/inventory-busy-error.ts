import { CommerceError } from '@commerceworker/util';
export class InventoryBusyError extends CommerceError {
  readonly reservationId: string;
  constructor(reservationId: string) {
    super('transient');
    this.reservationId = reservationId;
  }
}
