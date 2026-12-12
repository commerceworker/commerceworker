import { CommerceError } from '@commerce-primitives/util';
export class VerificationError extends CommerceError {
  constructor() {
    super('verification');
  }
}
