import { boundedList, type Context, context, identifier, integer } from '@commerce-primitives/util';
import { type FixtureLimits, FixtureTable } from '@commerce-primitives/util/testing';
import { type VerificationKey, verificationKey, type WebhookKeySource } from '../src/envelope.ts';
export class MemoryWebhookKeys extends FixtureTable<VerificationKey> implements WebhookKeySource {
  #max: number;
  constructor(
    records: readonly VerificationKey[],
    options: FixtureLimits & { readonly candidates?: number } = {},
  ) {
    super(records, verificationKey, options);
    this.#max = integer(options.candidates ?? 2);
  }
  async keys(
    ctx: Context,
    endpoint: string,
    kid: string,
    s: AbortSignal,
  ): Promise<readonly VerificationKey[]> {
    identifier(endpoint);
    identifier(kid);
    const found = this.rows(context(ctx).tenant, s).filter(
      (r) => r.endpoint === endpoint && r.keyId === kid,
    );
    return boundedList(found, this.#max).map((r) => ({ ...r }));
  }
}
