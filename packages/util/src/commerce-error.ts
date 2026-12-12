export type ErrorCode =
  | 'verification'
  | 'insufficient_stock'
  | 'invalid'
  | 'capacity'
  | 'aborted'
  | 'timeout'
  | 'transient'
  | 'conflict'
  | 'idempotency'
  | 'expired'
  | 'closed'
  | 'currency'
  | 'internal'
  | 'reconciliation';
export type RetryClass = 'never' | 'retry' | 'reload' | 'reconcile';
/** The only part of a cause that survives: its code and retry class, never its message. */
export type SafeCause = Readonly<{ code: ErrorCode; retry: RetryClass }>;
export class CommerceError extends Error {
  readonly code: ErrorCode;
  readonly retry: RetryClass;
  constructor(code: ErrorCode, options?: ErrorOptions) {
    super(
      safeCode(code),
      options && 'cause' in options
        ? { cause: Object.freeze(safeDiagnostic(options.cause)) }
        : undefined,
    );
    this.code = safeCode(code);
    this.name = new.target.name;
    this.retry = retryClass(this.code);
  }
}
function retryClass(code: ErrorCode): RetryClass {
  switch (code) {
    case 'transient':
      return 'retry';
    case 'conflict':
      return 'reload';
    case 'timeout':
    case 'internal':
    case 'reconciliation':
      return 'reconcile';
    default:
      return 'never';
  }
}
/** True for any code a CommerceError can carry. Use it to decode stored error codes. */
export function isErrorCode(value: unknown): value is ErrorCode {
  return value === 'invalid' || safeCode(value) !== 'invalid';
}
function safeCode(code: unknown): ErrorCode {
  switch (code) {
    case 'verification':
    case 'insufficient_stock':
    case 'capacity':
    case 'aborted':
    case 'timeout':
    case 'transient':
    case 'conflict':
    case 'idempotency':
    case 'expired':
    case 'closed':
    case 'currency':
    case 'internal':
    case 'reconciliation':
      return code;
    default:
      return 'invalid';
  }
}
/**
 * Reduces any thrown value to an enumerated code and retry class. A value that is not a
 * CommerceError is `internal`: its outcome is unknown, so callers reconcile rather than give up.
 */
export function safeDiagnostic(error: unknown): SafeCause {
  let code: ErrorCode = 'internal';
  try {
    if (error instanceof CommerceError)
      code = safeCode(Object.getOwnPropertyDescriptor(error, 'code')?.value);
  } catch {
    /* Opaque exceptions carry no diagnostic fields. */
  }
  return { code, retry: retryClass(code) };
}

/** Rebuilds failures from an untrusted operation using only allowlisted diagnostic fields. */
export function operationError(error: unknown): CommerceError {
  return new CommerceError(safeDiagnostic(error).code, { cause: error });
}
