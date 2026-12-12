import { CommerceError } from '@commerceworker/util';
/** An authenticity, format or scope failure. Verification never reveals which check failed. */
export class VerificationError extends CommerceError {
  constructor(options?: ErrorOptions) {
    super('verification', options);
  }
}
