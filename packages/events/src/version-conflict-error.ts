import { CommerceError } from '@commerceworker/util';
export class VersionConflictError extends CommerceError {
  constructor() {
    super('conflict');
  }
}
