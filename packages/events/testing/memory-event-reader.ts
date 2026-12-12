import type { Context } from '@commerce-primitives/util';
import type { EventPage, EventReader } from '../src/index.ts';
export class MemoryEventReader implements EventReader {
  #reader: EventReader;
  constructor(reader: EventReader) {
    if (typeof reader?.read !== 'function') throw new TypeError('Invalid reader');
    this.#reader = reader;
  }
  read(ctx: Context, after: string | null, limit: number, signal: AbortSignal): Promise<EventPage> {
    return this.#reader.read(ctx, after, limit, signal);
  }
}
