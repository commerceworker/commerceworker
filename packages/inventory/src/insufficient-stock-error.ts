import { boundedList, CommerceError, identifier } from '@commerceworker/util';
export class InsufficientStockError extends CommerceError {
  readonly lines: readonly string[];
  constructor(lines: readonly string[], options?: ErrorOptions, maxItems = 10000) {
    super('insufficient_stock', options);
    this.lines = Object.freeze(boundedList(lines, maxItems).map(identifier));
  }
}
