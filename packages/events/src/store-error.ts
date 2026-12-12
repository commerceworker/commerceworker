import { AbortedError, CapacityError, CommerceError, safeDiagnostic } from '@commerceworker/util';
import { IdempotencyConflictError } from './idempotency-conflict-error.ts';
import { VersionConflictError } from './version-conflict-error.ts';

/**
 * Maps an adapter failure to a sanitized CommerceError. The four specific error classes are reconstructed
 * from their codes. Other CommerceErrors are also rebuilt so no adapter-defined
 * property leaks. Any other failure is `internal` for a read and `timeout` for a commit, because a
 * commit that failed in an unknown way may still have been applied: reconcile with `receipt`.
 */
export function storeError(error: unknown, write: boolean): CommerceError {
  const { code } = safeDiagnostic(error);
  const options = { cause: error };
  switch (code) {
    case 'conflict':
      return new VersionConflictError(options);
    case 'idempotency':
      return new IdempotencyConflictError(options);
    case 'capacity':
      return new CapacityError(options);
    case 'aborted':
      return new AbortedError(options);
    case 'internal':
      return new CommerceError(write ? 'timeout' : 'internal', options);
    default:
      return new CommerceError(code, options);
  }
}
