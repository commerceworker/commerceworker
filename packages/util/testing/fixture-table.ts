import { boundedList } from '../src/boundaries.ts';
import { checkAbort } from '../src/check-abort.ts';
import { CommerceError } from '../src/commerce-error.ts';
import { integer } from '../src/contracts.ts';

export interface FixtureLimits {
  readonly records?: number;
  readonly tenantRecords?: number;
  readonly bytes?: number;
}
export abstract class FixtureTable<T extends { readonly tenant: string }> {
  #tenants = new Map<string, T[]>();
  #closed = false;
  protected constructor(rows: readonly T[], validate: (row: T) => T, limits: FixtureLimits = {}) {
    const tenantLimit = integer(limits.tenantRecords ?? 2000);
    let remaining = integer(limits.bytes ?? 32 * 1024 * 1024);
    const encoder = new TextEncoder();
    try {
      for (const input of boundedList(rows, limits.records ?? 10000)) {
        const row = validate(input);
        const group = this.#tenants.get(row.tenant) ?? [];
        if (group.length >= tenantLimit) throw new RangeError('Tenant fixture limit');
        const json = JSON.stringify(row, (_, value: unknown) =>
          typeof value === 'bigint' ? String(value) : value,
        );
        remaining -= encoder.encode(json).length;
        if (remaining < 0) throw new RangeError('Fixture byte limit');
        group.push(row);
        this.#tenants.set(row.tenant, group);
      }
    } catch (error) {
      if (
        error instanceof RangeError ||
        (error instanceof CommerceError && error.code === 'capacity')
      )
        throw new RangeError('Fixture exceeds limits');
      throw new TypeError('Invalid fixture');
    }
  }
  protected rows(tenant: string, signal: AbortSignal): readonly T[] {
    checkAbort(signal);
    if (this.#closed) throw new CommerceError('closed');
    return this.#tenants.get(tenant) ?? [];
  }
  async close(signal?: AbortSignal): Promise<void> {
    this.#closed = true;
    this.#tenants.clear();
    if (signal) checkAbort(signal);
  }
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}
