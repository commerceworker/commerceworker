import { CommerceError } from '@commerceworker/util';
export class InvalidCartTransitionError extends CommerceError {
  constructor() {
    super('invalid');
  }
}
