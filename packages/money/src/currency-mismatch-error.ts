import { CommerceError } from '@commerceworker/util';
export class CurrencyMismatchError extends CommerceError {
  constructor() {
    super('currency');
  }
}
