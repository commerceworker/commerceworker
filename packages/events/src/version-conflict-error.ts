import { CommerceError } from '@commerceworker/util';
export class VersionConflictError extends CommerceError {
  constructor(options?: ErrorOptions) {
    super('conflict', options);
  }
}
