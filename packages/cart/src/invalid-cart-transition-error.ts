import { CommerceError } from '@commerceworker/util';
export class InvalidCartTransitionError extends CommerceError {
  constructor(options?: ErrorOptions) {
    super('invalid', options);
  }
}
