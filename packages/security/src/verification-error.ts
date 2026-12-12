import { CommerceError } from '@commerceworker/util';
export class VerificationError extends CommerceError {
  constructor() {
    super('verification');
  }
}
