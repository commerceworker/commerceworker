import { CommerceError } from '@commerceworker/util';

/**
 * Automatic recovery cannot settle this attempt. It has been parked on the
 * `payment_reconciliation` due queue; settle it with `PaymentService.resolve`. The retry class is
 * `reconcile`: retrying the same call does not help.
 */
export class ReconciliationRequiredError extends CommerceError {
  constructor(options?: ErrorOptions) {
    super('reconciliation', options);
  }
}
