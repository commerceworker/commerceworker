import { CommerceError } from './commerce-error.ts';
export class AbortedError extends CommerceError {
  constructor() {
    super('aborted');
  }
}
