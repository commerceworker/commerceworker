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
  | 'currency';
export class CommerceError extends Error {
  readonly code: ErrorCode;
  readonly retry: 'never' | 'retry' | 'reload' | 'reconcile';
  constructor(code: ErrorCode, options?: ErrorOptions) {
    super(
      safeCode(code),
      options && 'cause' in options ? { cause: new Error('Commerce operation failed') } : undefined,
    );
    this.code = safeCode(code);
    this.name = new.target.name;
    this.retry =
      this.code === 'transient'
        ? 'retry'
        : this.code === 'conflict'
          ? 'reload'
          : this.code === 'timeout'
            ? 'reconcile'
            : 'never';
  }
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
      return code;
    default:
      return 'invalid';
  }
}
export function safeDiagnostic(error: unknown): Readonly<{ code: ErrorCode }> {
  return { code: error instanceof CommerceError ? safeCode(error.code) : 'invalid' };
}
