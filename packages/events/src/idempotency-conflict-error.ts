import { CommerceError } from '@commerceworker/util';
export class IdempotencyConflictError extends CommerceError {
  constructor() {
    super('idempotency');
  }
}
