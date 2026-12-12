import { CommerceError } from '@commerceworker/util';
export class QuoteExpiredError extends CommerceError {
  constructor() {
    super('expired');
  }
}
