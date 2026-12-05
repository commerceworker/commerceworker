/**
 * The RPC surface the web app reaches through its service binding. The web app has already
 * authorized the caller; this layer trusts it.
 */

import { WorkerEntrypoint } from 'cloudflare:workers';
import {
  atLeast,
  type CartAttachment,
  type CartOp,
  type CopilotRequest,
  type CopilotResult,
  type CreateCartInput,
  DRAFT_BOUND_TOOLS,
  type EngineRpc,
  HEALTH_WRITE_PATH,
  healthReport,
  isRestOperationTool,
  NAME_THE_DRAFT,
  type OrderState,
  operationCall,
  type PaymentEvent,
  PERSON_CONFIRMS,
  PERSON_CONFIRMS_TOOLS,
  type PluginCase,
  type Principal,
  parseMailboxes,
  pluginBinding,
  runHealthChecks,
  type SignedActor,
  type StartOrderInput,
  type StartOrderOnceInput,
  type TaxCertificateInput,
  TOOL_INPUTS,
  type ToolInput,
  verifyHealthCheck,
} from '@commerceworker/core';
import type { ProductDraftRequest } from '@commerceworker/core/product';
import type { z } from 'zod';
import { A2A_PATH, a2aCaller, handleA2A } from './a2a/route';
import type { VoteResult } from './agent';
import { routeAgents } from './agent-routes';
import { copilot } from './ai';
import { Refused } from './assistant/data';
import { draftProductContent } from './assistant/product-draft';
import { runTool } from './assistant/tools';
import { cancelCart, cartSnapshot, changeCart, createCart, submitCart } from './cart/carts';
import { searchCartProducts } from './cart/search';
import { probeBucket } from './health';
import { handleMcp, MCP_PATH } from './mcp';
import { a2aAgent, cartAgent, healthProbe, orderAgent } from './namespaces';
import { fromOutside, startOrder, startOrderOnce } from './orders';
import { handleStripeEvent } from './payment-events';
import { installedPlugins, pinnedManifest } from './plugin-host';
import * as installs from './plugin-installs';
import { manifests, plugin, pluginStatuses, pluginUsage } from './plugins';
import { rpcActor } from './principal';
import { reindexProducts } from './product-index';
import { separationRefusal } from './separation';
import { eraseDataSubject, exportDataSubject } from './subjects';
import {
  addTaxCertificate,
  listTaxCertificates,
  revokeTaxCertificate,
  verifyTaxCertificate,
} from './tax-certificates';
import { ucpProfile } from './ucp/config';
import { bulkJobStore, d1Reachable, d1Writable, orderRecords } from './wire';

/** A binding call without an actor the web app signed for it. */
const UNSIGNED = { ok: false as const, error: 'This call must name who is acting.' };

export class EngineApi extends WorkerEntrypoint<Env> implements EngineRpc {
  /**
   * The web app proxies the agent WebSockets (`/agents/order-agent/:id`,
   * `/agents/assistant-agent/:id`, a staff cart's), MCP (`/mcp`) and A2A (`/a2a`) here. The
   * storefront's cart sockets and UCP (`/ucp/*`) are `StorefrontApi.fetch`'s.
   */
  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/health')
      return Response.json({ ok: true, service: 'commerceworker-engine' });
    if (url.pathname === MCP_PATH) return handleMcp(request);
    if (url.pathname === A2A_PATH) return handleA2A(request, this.env);
    return routeAgents(request, this.env);
  }

  private agent(orderId: string) {
    return orderAgent(this.env, orderId);
  }

  async startBulkImport(id: string, signed: SignedActor) {
    const actor = await rpcActor(this.env, signed, `bulk-import:${id}`);
    if (actor?.kind !== 'staff' || !atLeast(actor.role, 'operator'))
      throw new Error('Operator role required.');
    const job = await bulkJobStore(this.env).get(id);
    if (!job) throw new Error('Unknown import.');
    if (job.status !== 'queued') return;
    try {
      await this.env.BULK_IMPORT.create({ id, params: {} });
    } catch (err) {
      // A retry can arrive after the instance was created but before its first step.
      const instance = await this.env.BULK_IMPORT.get(id);
      if ((await instance.status()).status === 'unknown') throw err;
    }
  }

  startOrder(input: StartOrderInput) {
    return startOrder(this.env, fromOutside(input));
  }

  startOrderOnce(input: StartOrderOnceInput) {
    return startOrderOnce(this.env, fromOutside(input));
  }

  async sendEvent(orderId: string, event: string, payload?: Record<string, unknown>) {
    if (!(await this.snapshot(orderId))) return { delivered: false, notFound: true as const };
    // Held until a step waits for it when none does yet (`held: true`).
    const r = await this.agent(orderId).deliver(event, payload ?? {}, { hold: true });
    if (r.delivered)
      return 'duplicate' in r
        ? { delivered: true, duplicate: true as const }
        : { delivered: true, nodeId: r.nodeId };
    return 'held' in r && r.held ? { delivered: false, held: true as const } : { delivered: false };
  }

  paymentEvent(event: PaymentEvent) {
    return handleStripeEvent(this.env, event);
  }

  async decide(
    orderId: string,
    nodeId: string,
    decision: 'approved' | 'rejected',
    signed: SignedActor,
    note?: string,
    onBehalfOf?: string,
  ) {
    const actor = await rpcActor(this.env, signed, `decide:${orderId}`);
    if (actor?.kind !== 'staff')
      return { ok: false as const, reason: 'forbidden' as const, error: UNSIGNED.error };
    if (!atLeast(actor.role, 'approver'))
      return {
        ok: false as const,
        reason: 'forbidden' as const,
        error: 'This needs the Approver role.',
      };
    const { name: by, id: deciderId } = actor;
    const s = await this.snapshot(orderId);
    // An order recorded with no run behind it (imported, or written straight to D1) has an
    // approval row nothing will ever resume: say so, rather than that the order is gone.
    if (!s)
      return {
        ok: false as const,
        reason: (await this.recorded(orderId)) ? ('no_run' as const) : ('not_found' as const),
      };
    if (!s.waits.some((w) => w.kind === 'approval' && w.nodeId === nodeId))
      return { ok: false as const, reason: 'not_waiting' as const };
    const own = await separationRefusal(this.env, orderId, deciderId);
    if (own) return { ok: false as const, reason: 'own_order' as const, error: own };
    const voted = (await this.agent(orderId).castVote({
      nodeId,
      decision,
      by,
      note,
      deciderId,
      onBehalfOf,
      role: actor.role,
    })) as VoteResult;
    if (!voted.ok) return { ok: false as const, reason: 'refused' as const, error: voted.error };
    return { ok: true as const, outcome: voted.outcome, tally: voted.tally };
  }

  exportDataSubject(email: string) {
    return exportDataSubject(this.env, email);
  }

  eraseDataSubject(email: string) {
    return eraseDataSubject(this.env, email);
  }

  async cancel(orderId: string, reason: string) {
    if (!(await this.snapshot(orderId)))
      return { ok: false as const, reason: 'not_found' as const };
    const r = (await this.agent(orderId).cancel(reason)) as { ok: boolean; error?: string };
    if (r.ok) return { ok: true as const };
    // The run couldn't be stopped: the order is still live and the cancel is being retried.
    return r.error
      ? { ok: false as const, reason: 'not_stopped' as const }
      : { ok: false as const, reason: 'finished' as const };
  }

  async intakeMailboxes() {
    return parseMailboxes(this.env.INTAKE_MAILBOXES);
  }

  /** Whether D1 has the order, whatever its agent holds. */
  private async recorded(orderId: string) {
    return orderRecords(this.env).exists(orderId);
  }

  async snapshot(orderId: string): Promise<OrderState | null> {
    const s = (await this.agent(orderId).snapshot()) as OrderState;
    return s.orderId ? s : null;
  }

  copilot(req: CopilotRequest): Promise<CopilotResult> {
    return copilot(this.env, req);
  }

  async dropA2aPushes(
    kind: 'user' | 'token',
    id: string,
    grants: readonly string[] = [],
    grantsOnly = false,
  ) {
    let configs = 0;
    for (const name of [
      ...(grantsOnly && grants.length ? [] : [a2aCaller({ kind, id })]),
      ...grants.map((grant) => a2aCaller({ kind, id, grant })),
    ])
      configs += await a2aAgent(this.env, name).dropPushes();
    return { configs };
  }

  async runOperation(name: string, input: unknown, signed: SignedActor, key?: string) {
    // Only what REST offers: the web app's table is not the only allowlist.
    if (!isRestOperationTool(name))
      return { ok: false as const, status: 404 as const, error: 'No such operation.' };
    const actor = await rpcActor(this.env, signed, await operationCall(name, input));
    if (actor?.kind !== 'staff') return { ...UNSIGNED, status: 403 as const };
    // What a person always confirms over MCP (prices, tax), a token never does over REST.
    if (PERSON_CONFIRMS_TOOLS.includes(name) && !actor.person)
      return { ok: false as const, status: 403 as const, error: PERSON_CONFIRMS };
    const parsed = (TOOL_INPUTS[name] as z.ZodObject).safeParse(input ?? {});
    if (!parsed.success)
      return {
        ok: false as const,
        status: 400 as const,
        error: parsed.error.issues
          .map((i) => `${i.path.join('.') || 'body'}: ${i.message}`)
          .join('; '),
      };
    // A person signed in, or an API token: some actions (verifying a certificate) take only a person.
    // An OAuth app's grant and client ride along, so the audit trail names it as MCP's does.
    const p = {
      kind: actor.person ? 'user' : 'token',
      id: actor.id,
      name: actor.name,
      role: actor.role,
      ...(actor.grant ? { grant: actor.grant } : {}),
      ...(actor.client ? { client: actor.client } : {}),
    } as Principal;
    // A publish or test is held to the draft its caller read, as MCP's confirm holds the previewed one.
    const draft = (parsed.data as { draft?: string }).draft;
    if (DRAFT_BOUND_TOOLS.includes(name) && !draft)
      return { ok: false as const, status: 400 as const, error: NAME_THE_DRAFT };
    try {
      const value = await runTool(this.env, p, name, parsed.data as ToolInput<typeof name>, {
        via: 'API',
        confirmed: draft && DRAFT_BOUND_TOOLS.includes(name) ? { bound: { draft } } : 'direct',
        ...(key ? { key: `api:${actor.id}:${key}` } : {}),
      });
      return { ok: true as const, value };
    } catch (err) {
      if (err instanceof Refused) return { ok: false as const, error: err.message };
      throw err;
    }
  }

  async runReplenish() {
    const instance = await this.env.REPLENISH.create({ params: {} });
    return { instanceId: instance.id };
  }

  async reindexProducts(signed: SignedActor) {
    const actor = await rpcActor(this.env, signed, 'reindex-products');
    if (actor?.kind !== 'staff') return UNSIGNED;
    if (!atLeast(actor.role, 'admin'))
      return { ok: false as const, error: 'This needs the Admin role.' };
    return { ok: true as const, value: await reindexProducts(this.env) };
  }

  async draftProductContent(key: string, request: ProductDraftRequest, signed: SignedActor) {
    const actor = await rpcActor(this.env, signed, `draft-product:${key}`);
    if (actor?.kind !== 'staff') return UNSIGNED;
    if (!atLeast(actor.role, 'operator'))
      return { ok: false as const, error: 'This needs the Operator role.' };
    const p = { kind: 'user' as const, id: actor.id, name: actor.name, role: actor.role };
    try {
      const value = await draftProductContent(this.env, p, key, request ?? {});
      return { ok: true as const, value };
    } catch (err) {
      if (err instanceof Refused) return { ok: false as const, error: err.message };
      throw err;
    }
  }

  async health() {
    // Each installed plugin answers, just now, with a manifest the engine accepts.
    const statuses = await pluginStatuses(this.env, true);
    const plugins = Object.fromEntries(
      statuses.map((p) => [
        pluginBinding(p.id).toLowerCase(),
        async () => {
          if (!p.healthy) throw new Error(p.error);
        },
      ]),
    );
    return runHealthChecks('commerceworker-engine', {
      db: () => d1Reachable(this.env),
      docs: () => this.env.DOCS.head('health'),
      ...plugins,
    });
  }

  async writeHealth(signed: string) {
    // Only CI can sign the check (from the principal key the two Workers share), so a caller
    // without it costs no writes; refused, it also shows the web app and engine disagree on keys.
    const keys = [this.env.PRINCIPAL_KEY, this.env.PRINCIPAL_KEY_PREVIOUS];
    if (!(await verifyHealthCheck(keys, signed, HEALTH_WRITE_PATH)))
      return healthReport('commerceworker-engine', { signature: 'fail' });
    const id = `engine-${crypto.randomUUID()}`;
    return runHealthChecks('commerceworker-engine', {
      db: () => d1Writable(this.env, id),
      docs: () => probeBucket(this.env.DOCS, id, (p) => this.ctx.waitUntil(p)),
      objects: () => healthProbe(this.env).probe(id),
    });
  }

  ucpProfile(origin: string) {
    return ucpProfile(this.env, origin);
  }

  pluginCatalog() {
    return pluginStatuses(this.env);
  }

  pluginUsage(id: string) {
    return pluginUsage(this.env, id);
  }

  listPluginInstalls() {
    return installs.listPluginInstalls(this.env);
  }

  pluginPublishers() {
    return Promise.resolve(installs.publisherNames(this.env));
  }

  uploadPlugin(bundle: string, by: string) {
    return installs.refusable(() => installs.uploadPlugin(this.env, bundle, by));
  }

  approvePlugin(id: string, sha: string, grant: { personalData: boolean }, by: string) {
    return installs.refusable(() => installs.approvePlugin(this.env, id, sha, grant, by));
  }

  setPluginSecret(id: string, name: string, value: string, by: string) {
    return installs.refusable(() => installs.setPluginSecret(this.env, id, name, value, by));
  }

  setPluginEnabled(id: string, enabled: boolean) {
    return installs.refusable(() => installs.setPluginEnabled(this.env, id, enabled));
  }

  rollbackPlugin(id: string, sha: string) {
    return installs.refusable(() => installs.rollbackPlugin(this.env, id, sha));
  }

  uninstallPlugin(id: string, by: string) {
    return installs.refusable(() => installs.uninstallPlugin(this.env, id, by));
  }

  runPluginCases(id: string, sha: string, cases: PluginCase[], _by: string) {
    return installs.refusable(() => installs.runPluginCases(this.env, id, sha, cases));
  }

  async pluginFetch(id: string, request: Request) {
    // Only a sandboxed plugin's pages come this way; a Worker plugin's the web app reaches itself.
    if (!(await installedPlugins(this.env)).some((p) => p.id === id && p.runtime === 'sandboxed'))
      return new Response('Not found', { status: 404 });
    await manifests(this.env);
    // Only a plugin whose pinned manifest has pages: one without (an assistant draft's rules, say)
    // serves none, whatever its code answers.
    const m = await pinnedManifest(this.env, id);
    if (!m || (!m.nav.length && !m.publicPaths.length))
      return new Response('Not found', { status: 404 });
    const stub = await plugin(this.env, id, 'serve');
    if (!stub) return new Response('Not found', { status: 404 });
    return stub.fetch(request);
  }

  createCart(input: CreateCartInput) {
    return createCart(this.env, input);
  }

  cartSnapshot(id: string) {
    return cartSnapshot(this.env, id);
  }

  async changeCart(cartId: string, op: CartOp, signed: SignedActor) {
    const actor = await this.cartActor(cartId, signed);
    return actor?.kind === 'staff' ? changeCart(this.env, cartId, op, actor) : UNSIGNED;
  }

  async submitCart(cartId: string, signed: SignedActor, version?: number) {
    const actor = await this.cartActor(cartId, signed);
    return actor?.kind === 'staff' ? submitCart(this.env, cartId, actor, version) : UNSIGNED;
  }

  async cancelCart(cartId: string, signed: SignedActor) {
    const actor = await this.cartActor(cartId, signed);
    return actor?.kind === 'staff' ? cancelCart(this.env, cartId, actor) : UNSIGNED;
  }

  /** The staff member the web app signed this cart call for: never a caller's own say. */
  private cartActor(cartId: string, signed: SignedActor) {
    return rpcActor(this.env, signed, `cart:${cartId}`);
  }

  async attachToCart(
    cartId: string,
    attachment: Omit<CartAttachment, 'by' | 'at'>,
    signed: SignedActor,
  ) {
    const actor = await this.cartActor(cartId, signed);
    if (!actor) return UNSIGNED;
    if (!(await cartSnapshot(this.env, cartId)))
      return { ok: false as const, error: 'No such cart.' };
    return cartAgent(this.env, cartId).attachAs(actor, attachment);
  }

  async searchCartProducts(cartId: string, q: string, signed: SignedActor) {
    const actor = await this.cartActor(cartId, signed);
    if (!actor) return UNSIGNED;
    return searchCartProducts(this.env, cartId, actor, typeof q === 'string' ? q : '');
  }

  taxCertificates(customerId: string) {
    return listTaxCertificates(this.env, customerId);
  }

  async addTaxCertificate(customerId: string, input: TaxCertificateInput, signed: SignedActor) {
    const actor = await this.certificateActor(customerId, signed);
    return 'error' in actor ? actor : addTaxCertificate(this.env, customerId, input, actor);
  }

  async verifyTaxCertificate(customerId: string, id: string, signed: SignedActor) {
    const actor = await this.certificateActor(customerId, signed);
    return 'error' in actor ? actor : verifyTaxCertificate(this.env, customerId, id, actor);
  }

  async revokeTaxCertificate(customerId: string, id: string, signed: SignedActor) {
    const actor = await this.certificateActor(customerId, signed);
    return 'error' in actor ? actor : revokeTaxCertificate(this.env, customerId, id, actor);
  }

  /** Staff, Operator or above, signed for this customer's certificates; else why not. */
  private async certificateActor(customerId: string, signed: SignedActor) {
    const actor = await rpcActor(this.env, signed, `tax-certificates:${customerId}`);
    if (actor?.kind !== 'staff') return UNSIGNED;
    if (!atLeast(actor.role, 'operator'))
      return { ok: false as const, error: 'This needs the Operator role.' };
    return actor;
  }
}
