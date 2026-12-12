import { CommerceError } from '@commerce-primitives/util';
export class IdempotencyConflictError extends CommerceError {
  constructor() {
    super('idempotency');
  }
}
