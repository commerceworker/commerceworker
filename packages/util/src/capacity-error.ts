import { CommerceError } from './commerce-error.ts';
export class CapacityError extends CommerceError {
  constructor(options?: ErrorOptions) {
    super('capacity', options);
  }
}
