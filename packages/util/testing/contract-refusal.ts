import { CommerceError, type ErrorCode } from '../src/commerce-error.ts';
/**
 * Asserts that an adapter refuses a request with a CommerceError. Pass `code` to pin the stable
 * error code a conforming implementation must use.
 */
export async function expectRefusal(
  call: (signal: AbortSignal) => Promise<unknown>,
  signal: AbortSignal,
  code?: ErrorCode,
): Promise<void> {
  try {
    await call(signal);
  } catch (error) {
    if (!(error instanceof CommerceError)) throw new Error('Adapter refused with an untyped error');
    if (code !== undefined && error.code !== code)
      throw new Error(`Adapter refused with ${error.code}, expected ${code}`);
    return;
  }
  throw new Error('Adapter accepted an invalid request');
}
