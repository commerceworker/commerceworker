export async function expectRefusal(
  call: (signal: AbortSignal) => Promise<unknown>,
  signal: AbortSignal,
): Promise<void> {
  try {
    await call(signal);
  } catch {
    return;
  }
  throw new Error('Adapter accepted an invalid request');
}
