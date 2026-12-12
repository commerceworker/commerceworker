import { CommerceError } from '@commerceworker/util';
export class IdempotencyConflictError extends CommerceError {
  constructor(options?: ErrorOptions) {
    super('idempotency', options);
  }
}
