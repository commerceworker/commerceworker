import { CommerceError } from '@commerce-primitives/util';
export class InvalidCartTransitionError extends CommerceError {
  constructor() {
    super('invalid');
  }
}
