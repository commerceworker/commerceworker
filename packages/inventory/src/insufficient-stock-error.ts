import { CommerceError } from '@commerceworker/util';
export class InsufficientStockError extends CommerceError {
  readonly lines: readonly string[];
  constructor(lines: readonly string[]) {
    super('insufficient_stock');
    this.lines = Object.freeze([...lines]);
  }
}
