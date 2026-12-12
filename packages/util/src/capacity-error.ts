import { CommerceError } from './commerce-error.ts';
export class CapacityError extends CommerceError {
  constructor() {
    super('capacity');
  }
}
