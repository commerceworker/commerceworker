import { CommerceError } from '@commerce-primitives/util';
export class VersionConflictError extends CommerceError {
  constructor() {
    super('conflict');
  }
}
