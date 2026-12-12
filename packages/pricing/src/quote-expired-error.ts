import { CommerceError } from '@commerce-primitives/util';
export class QuoteExpiredError extends CommerceError {
  constructor() {
    super('expired');
  }
}
