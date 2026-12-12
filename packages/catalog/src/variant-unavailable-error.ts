import { CommerceError } from '@commerceworker/util';
/** Requested variants that exist but are not enabled for sale. Code `invalid`. */
export class VariantUnavailableError extends CommerceError {
  readonly variantIds: readonly string[];
  constructor(variantIds: readonly string[], options?: ErrorOptions) {
    super('invalid', options);
    this.variantIds = Object.freeze([...variantIds]);
  }
}
