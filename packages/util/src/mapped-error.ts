import { CommerceError, operationError } from './commerce-error.ts';

/** An error mapper for operation decorators. The default keeps only the diagnostic code. */
export type ErrorMapper = (error: unknown) => CommerceError;

/**
 * Applies a caller-supplied mapper. A mapper that throws or returns anything other than a
 * CommerceError falls back to the code-only rebuild, so it cannot change the failure's safety.
 */
export function mappedError(map: ErrorMapper, error: unknown): CommerceError {
  try {
    const mapped = map(error);
    if (mapped instanceof CommerceError) return mapped;
  } catch {
    /* Fall through to the safe rebuild. */
  }
  return operationError(error);
}
