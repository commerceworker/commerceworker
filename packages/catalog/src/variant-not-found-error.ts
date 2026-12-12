import { boundedList, CommerceError, identifier } from '@commerceworker/util';
/** Requested variants the catalog did not return. Code `invalid`. IDs are opaque, not secrets. */
export class VariantNotFoundError extends CommerceError {
  readonly variantIds: readonly string[];
  constructor(variantIds: readonly string[], options?: ErrorOptions, maxItems = 10000) {
    super('invalid', options);
    this.variantIds = Object.freeze(boundedList(variantIds, maxItems).map(identifier));
  }
}
