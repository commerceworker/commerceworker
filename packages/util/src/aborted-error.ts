import { CommerceError } from './commerce-error.ts';
export class AbortedError extends CommerceError {
  constructor(options?: ErrorOptions) {
    super('aborted', options);
  }
}
