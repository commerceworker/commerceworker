import { CommerceError } from '@commerce-primitives/util';
export class CurrencyMismatchError extends CommerceError {
  constructor() {
    super('currency');
  }
}
