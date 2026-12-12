import { AbortedError } from './aborted-error.ts';
export function checkAbort(signal: AbortSignal): void {
  if (signal.aborted) throw new AbortedError();
}
