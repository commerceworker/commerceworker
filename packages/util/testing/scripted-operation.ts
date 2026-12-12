import { CapacityError } from '../src/capacity-error.ts';
import { checkAbort } from '../src/check-abort.ts';
import { integer, type Operation } from '../src/contracts.ts';
export class ScriptedOperation<I, O> implements Operation<I, O> {
  #steps: ((input: I, signal: AbortSignal) => Promise<O>)[];
  constructor(steps: readonly ((input: I, signal: AbortSignal) => Promise<O>)[], limit = 100) {
    if (steps.length > integer(limit) || steps.some((s) => typeof s !== 'function'))
      throw new RangeError('Invalid script');
    this.#steps = [...steps];
  }
  async run(input: I, signal: AbortSignal): Promise<O> {
    checkAbort(signal);
    const step = this.#steps.shift();
    if (!step) throw new CapacityError();
    const result = await step(input, signal);
    checkAbort(signal);
    return result;
  }
  async close(signal?: AbortSignal): Promise<void> {
    this.#steps = [];
    if (signal) checkAbort(signal);
  }
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}
