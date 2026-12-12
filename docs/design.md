# CommerceWorker packages

The workspace implements all fifteen packages under the scope `@commerceworker`. This plan records design targets and illustrative signatures. For the implemented public interfaces, follow the [package index](../README.md#commerceworker).

A consumer can install money arithmetic alone, assemble a quote without persistence, or complete a checkout with a durable store and its own providers. The principal integration decision is the commit boundary. State, command receipts and domain events for a local business decision must succeed together. A payment processor sits outside that boundary, so a durable payment attempt must exist before contacting it.

## 1. Package map

Read each name as `@commerceworker/<name>`. The direct-dependency column is the adjacency list of the complete graph, including type imports. Rows are in topological order. Every edge points to an earlier row, so the graph is acyclic. Apps can replace a provider without changing this graph.

Every package exports `.`. A plus in the test column adds `/testing` for portable conformance cases, memory adapters and fixtures. Production consumers can explicitly import memory adapters from that entry. Budgets are proposed hard ceilings in KiB for the **whole bundled, minified, gzipped entry**, including reachable workspace imports. Both entries have independent budgets. These are targets to measure during implementation.

| Package | Owns | Main public surface | Direct dependencies | Main / testing KiB |
|---|---|---|---|---|
| util | Boundary types, diagnostics, execution policy | CommerceError, Clock, TraceSink, Operation, RetryingOperation, TimedOperation, TracedOperation, safeDiagnostic | — | 4 / +5 |
| money | Currency identity, exact arithmetic and allocation | currency, money, parseMoney, encodeMoney, roundRatio, allocate | util | 5 / — |
| events | Atomic aggregate commits and immutable audit feed | CommerceStore, EventReader, ChangeSet, CommitReceipt, DomainEvent | util | 5 / +10 |
| catalog | Sellable variant identity and availability for sale | Variant, CatalogReader, resolveVariants | util | 3 / +4 |
| promotion | Deterministic discount eligibility and allocation | PromotionRule, applyPromotions | util, money | 5 / — |
| tax | Tax quote and reconciliation per tax component | TaxProvider, apportionTax | util, money | 5 / +6 |
| shipping | Time-limited shipping offers | ShippingProvider, ShippingOffer, selectOffer | util, money | 3 / +4 |
| pricing | Assemble one immutable, expiring quote | PricingProvider, QuoteEngine, Quote, totalQuote | util, money, catalog, promotion, tax, shipping | 12 / +6 |
| cart | Versioned purchase intent and stable line identity | Cart, CartCommand, decideCart, CartService | util, events | 6 / — |
| inventory | Location stock, expiring reservations and allocation to an order | InventoryService, StockLevel, Reservation, decideSettlement | util, events | 8 / — |
| payment | Tokenized authorization, capture, void and refund attempts | PaymentProvider, PaymentService, Refund, decidePayment, decideRefund | util, money, events | 12 / +8 |
| fulfillment | Quantities handed over or delivered per order line | Fulfillment, FulfillmentCommand, decideFulfillment | util | 3 / — |
| order | Immutable commercial snapshot and order-level decisions | Order, OrderService, decideOrder | util, money, events, pricing, fulfillment, inventory, payment | 18 / — |
| security | Inbound webhook authenticity | WebhookVerifier, WebhookKeySource, VerifiedDelivery | util | 4 / +5 |
| checkout | Coordinate quote acceptance, stock, payment and order placement | Checkout, CheckoutService, CheckoutCommand, CheckoutResult | util, events, cart, pricing, inventory, payment, order | 22 / — |

Cart stores quantities, variant IDs and a currency code validated at quote time. Cart imports neither catalog nor pricing. A merchant can maintain a cart across changes to a price book. Order retains the accepted quote's versioned wire representation and allocation decisions. It never looks up today's prices to issue a refund. Security returns a verified delivery to an application handler. It has no dependency on checkout.

### Who owns each decision

The application chooses the system of record for each business decision. One merchant might keep stock reservations in the shared store, use an ERP for credit and invoicing, and use a warehouse system to confirm dispatch. Another can run those decisions locally. Assign one authority per decision within a tenant. A stored copy of an external balance, order or shipment must keep enough identity and revision information to reconcile it with its owner.

| Package | Existing integration boundary | When another system owns the decision |
|---|---|---|
| util | Inject clocks, operations and trace sinks. | The app supplies execution dependencies. Observer failures must leave the business outcome intact. |
| money | Pure functions over exact amounts, currencies, weights and rounding modes. | Translate external amounts at ingress and use the agreed rounding policy for reconciliation. Preserve the original booked amount. |
| events | Implement the store and event reader over one transaction boundary. | For delivery to another system, commit the outbound work with the local change and checkpoint delivery after acknowledgement. |
| catalog | A catalog reader supplies tenant-scoped variants. | Map external product and variant IDs to stable sellable identities. Resolve buyer access before exposing a restricted assortment. |
| promotion | The application supplies rules for deterministic evaluation. | A rule owner can publish supported rules today. An authority that commits scarce redemptions needs a reservation and release workflow. |
| tax | A tax provider supplies quote components. | Keep the accepted calculation with the order. A tax filing or posted document needs its own confirmed external operation. |
| shipping | A shipping provider supplies expiring offers. | Selecting a rate establishes the quoted service and price. Carrier booking or label purchase needs a separate recoverable command. |
| pricing | The app selects a price list and supplies a pricing provider. | A contract system can supply the applicable prices and revision. Bind the accepted quote to those terms. |
| cart | Cart decisions use stable line IDs and versioned writes. | An externally owned cart must support a conditional lock on the accepted version and a way to release it after failure. |
| inventory | The shared store commits stock reservations and settlement. | A warehouse authority must confirm the requested SKU, location, quantity and expiry. Only confirmed holds can satisfy placement. |
| payment | A processor handles financial effects through submission and lookup. | Use its confirmed outcome to advance the local attempt. An external credit authority can supply a distinct on-account commitment as proposed below. |
| fulfillment | Pure transitions validate shipment or grant quantities. | Bind warehouse dispatch and delivery confirmations to the fulfillment and its exact slices. Replaying a confirmation must consume stock once. |
| order | The order service archives accepted terms and commits order transitions. | If an ERP owns order acceptance, persist its order reference and decision before reporting placement. If it only receives a copy, track export separately. |
| security | The app supplies trusted tenant context and scoped verification keys. | Verify the sender through its signing protocol, then persist delivery deduplication and processing in the receiving application. |
| checkout | The coordinator composes cart, stock, payment and order decisions. | Track the required commitments for the purchase. Resume unresolved steps after restart and release commitments when placement fails. |

The middle column describes the current packages. External ownership of cart locks, warehouse reservations or order placement requires additional orchestration. Today's checkout commits all three through one shared store. A replacement storage adapter must still pass that atomic store contract. [Store contract](../packages/events/README.md) · [Current checkout](../packages/checkout/README.md)

For each new integration, specify what evidence permits the next transition. A quote needs scoped, versioned inputs and validity. A side effect needs a durable intent before submission, a stable operation ID and an authoritative way to resolve an ambiguous reply. Keep the result pending when it cannot be determined. Where an external effect can outlive a failed purchase, define its release or reversal. Exercise the contract with a lost reply, duplicate delivery and worker restart before treating the integration as interchangeable with the local implementation.

## 2. Domain contracts

Signatures are proposed TypeScript declarations. Below, named IDs are distinct branded strings validated at entry. Instants are safe integer UTC epoch milliseconds, quantities are bounded safe integers, versions start at one, and zero is the expected version for creation. All record members and arrays exposed by the API are readonly. Decode persisted records from unknown using a versioned codec before acting on them.

```ts
type Id<K extends string> = string & { readonly __brand: K }
type TenantId = Id<'tenant'>
type Context = Readonly<{ tenant: TenantId; correlation: Id<'correlation'> }>
type Command = Readonly<{ ctx: Context; key: Id<'command'>; expected: number }>
type Money = Readonly<{ currency: Currency; minor: bigint }>
type WireMoney = Readonly<{ currency: string; minor: string }>
type Rounding = 'halfEven' | 'halfAwayFromZero' | 'floor' | 'ceil' | 'towardZero'
declare function currency(code: string): Currency
declare function money(minor: bigint, currency: Currency): Money
declare function parseMoney(decimal: string, currency: Currency): Money
declare function encodeMoney(value: Money): WireMoney
declare function roundRatio(n: bigint, d: bigint, mode: Rounding): bigint
declare function allocate(total: Money, shares: readonly WeightedShare[]): readonly LineAmount[]
```

**Money and quotes.** Pin a dated currency/exponent table with provenance and a reviewed update procedure. Admit ISO 4217 codes with defined numeric minor units in the release's sales table. Persist the exponent and table revision in the order snapshot so historic orders can be read after a code retires. A three-letter regex and the host's Intl data are insufficient for validation. Intl is a display concern. Use decimal strings on the wire, canonical signed base-10 integers for minor units, and bigint end to end for amounts, intermediate products and rational rates. Reject exponent notation, excess fractional precision at input, mixed currency, zero denominators and oversized operands before multiplication. [ISO 4217 maintenance agency and currency lists](https://www.six-group.com/en/products-services/financial-information/market-reference-data/data-standards.html?printout=1)

For a discount or tax bucket, compute its rounded minor-unit total once under the named policy. Allocate the absolute total in proportion to nonnegative integer weights, take each floor, then distribute the remaining units by descending fractional remainder with immutable ASCII line ID as the tie-breaker. Restore the sign. Duplicate IDs fail. An all-zero basis accepts only a zero total. Example: a five-cent discount on three equally weighted lines A, B, C allocates 2, 2, 1 cents, even when the input order changes. Cap each discount bucket at its eligible remaining merchandise basis. A capped distribution redistributes only among eligible lines with capacity. Tax buckets are separate by jurisdiction, component and rate. A provider that supplies authoritative per-line amounts must pass the sum and currency checks. An aggregate-only response must identify its basis, affected lines, inclusion mode and rounding policy.

A quote records tenant, cart ID/version, input digest, rules and price-book revisions, currency, expiry, selected shipping offer and line-level gross, discounts, net, included and additional taxes. Apply promotions in explicit priority then rule-ID order, exclude ineligible lines, and evaluate exclusive groups deterministically. Compute freight and any freight tax as separately identified lines. Payable equals discounted merchandise plus freight plus **additional** tax. Included tax is a component of the charged price. Shipping and tax receive the same selected service and discounted bases used to total the quote. A provider may return several offers for one service; the request's optional `offer` names the one to charge, by default the offer whose ID equals the service. Reject duplicate, missing or extra quote lines, negative payable, wrong tenant/currency and expired offers. Quote expiry is the earliest provider/merchant expiry. Return a new quote for changed inputs and require acceptance before charging.

**Aggregate decisions.** Pure decisions inspect an immutable snapshot and return the next state plus typed facts, or throw a domain error. Stateful services inject their ports and commit the decision. Illustrative public entry signatures follow.

```ts
declare function resolveVariants(rows: readonly Variant[], ids: readonly VariantId[], tenant: TenantId, limit?: number): readonly Variant[]
declare function applyPromotions(lines: readonly EligibleLine[], rules: readonly PromotionRule[], at: number): DiscountAllocation
declare function apportionTax(bucket: TaxBucket, mode: Rounding, maxLines?: number, o?: { includedBps?: number; tolerance?: number }): readonly LineAmount[]
declare function selectOffer(offers: readonly ShippingOffer[], id: OfferId, at: number): ShippingOffer
declare function totalQuote(lines: readonly PricedLine[], freight: FreightLine): QuoteTotals
declare class QuoteEngine {
  constructor(o: QuoteEngineOptions) // catalog, prices, shipping, tax, clock, limits
  quote(input: QuoteRequest, signal: AbortSignal): Promise<Quote>
}
declare function decideCart(cart: Cart, action: CartCommand): Decision<Cart>
declare class CartService {
  constructor(store: CommerceStore, limits?: CartLimits)
  apply(command: Command, id: CartId, action: CartCommand, signal: AbortSignal): Promise<Cart>
  expire(ctx: Context, after: string | null, limit: number, signal: AbortSignal): Promise<Page<string>>
}
declare class InventoryService {
  constructor(store: CommerceStore, clock: Clock, limits?: InventoryLimits)
  reserve(command: Command, request: HoldRequest, signal: AbortSignal): Promise<Reservation>
  settle(command: Command, request: Settlement, signal: AbortSignal): Promise<Reservation>
  expire(ctx: Context, cursor: Cursor | null, limit: number, signal: AbortSignal): Promise<Page<ReservationId>>
}
declare function decideSettlement(r: Reservation, action: Settlement, at: number): Decision<Reservation>
declare function decidePayment(p: Payment, fact: PaymentFact): Decision<Payment>
declare function decideRefund(r: Refund, fact: RefundFact): Decision<Refund>
declare class PaymentService {
  constructor(store: CommerceStore, provider: PaymentProvider, clock: Clock, limits?: PaymentLimits, options?: PaymentOptions)
  execute(c: Command, action: PaymentAction, signal: AbortSignal): Promise<PaymentResult>
  reconcile(ctx: Context, attempt: AttemptId, signal: AbortSignal, expectedAccount?: AccountId): Promise<PaymentResult>
  observeExpiry(ctx: Context, attempt: AttemptId, signal: AbortSignal, expectedAccount?: AccountId): Promise<ExpiryObservation>
  resolve(c: Command, attempt: AttemptId, decision: ManualResolution, signal: AbortSignal): Promise<PaymentResult>
}
declare function decideFulfillment(f: Fulfillment, action: FulfillmentCommand): Decision<Fulfillment>
declare function decideOrder(o: Order, action: OrderCommand): Decision<Order>
declare class OrderService {
  constructor(o: OrderServiceOptions) // store, clock, limits
  apply(c: Command, id: OrderId, action: OrderCommand, signal: AbortSignal): Promise<Order>
  checkQuote(quote: Quote, signal: AbortSignal): Promise<void> // placement limits, before payment
}
declare class CheckoutService {
  constructor(o: CheckoutOptions) // one shared store, quote engine, payment service, clock, limits
  execute(c: Command, id: CheckoutId, action: CheckoutCommand, signal: AbortSignal): Promise<CheckoutResult>
  resume(ctx: Context, id: CheckoutId, signal: AbortSignal): Promise<CheckoutResult>
  recover(ctx: Context, after: string | null, limit: number, signal: AbortSignal): Promise<CheckoutRecoveryPage>
  recoveryStatus(ctx: Context, id: CheckoutId, signal: AbortSignal): Promise<CheckoutRecoveryStatus | null>
  quoted(ctx: Context, id: CheckoutId, expectedDigest: string | null, signal: AbortSignal): Promise<Quote | null>
}
```

Cart line identity is a cart-local monotonically increasing ordinal (persist the high-water mark). Removing and re-adding a SKU yields a fresh line ID. Bulk edits validate every selected ID and version before applying any edit. Rejection leaves the entire cart untouched. A variant identifies a sellable SKU, a physical/digital discriminator and a sale-enabled flag. Group physical lines by tenant, location and SKU for the stock check, retaining line allocations. Digital lines need no stock hold or shipping offer.

### Lifecycle diagrams

The following are transition diagrams. Each arrow requires the listed command or confirmed fact and an expected-version check for the persisted decision. Unlisted transitions fail. Replaying a successful command returns its original receipt. Terminal states have no outgoing arrows.

**Cart**
```text
open ──add / set / remove──► open
open ──accept checkout lock──► locked ──order placed──► converted
locked ──checkout compensated──► open
open ──cancel──► cancelled
open ──deadline──► expired
```
A lock names one checkout and its quoted cart version. Only the owning checkout may convert or unlock. Unlock at or after cart expiry transitions directly from locked to expired.

**Checkout**
```text
draft ──quote──► quoted ──requote──► quoted
quoted ──accept current quote + reserve──► processing
processing ──challenge──► awaiting_action ──resume──► processing
processing ──authorized + place order──► completed
processing / awaiting_action ──cancel, deadline or definitive failure──► compensating
compensating ──all effects settled──► cancelled / expired / failed
draft / quoted ──cancel or deadline──► cancelled / expired
```
Store the target terminal state on entry to compensation. After an unknown processor outcome keep processing or compensating and reconcile. A timeout alone cannot declare a checkout failed.

**Order**
```text
[creation] ──place from accepted snapshot──► placed
placed ──first partial dispatch──► partially_fulfilled
placed / partially_fulfilled ──dispatch remaining units──► fulfilled
partially_fulfilled ──another partial dispatch──► partially_fulfilled
fulfilled ──all delivered and payment settled──► closed
placed ──cancel before dispatch──► cancelling ──stock and funds settled──► cancelled
```
An order records ordered, allocated, dispatched and delivered quantity per line. A fulfilled order can still carry an independently progressing refund, including after closure. v1 supports cancellation of a wholly undispatched order. The cancellation worker commits the terminal order and removes its due entry together. Its completion receipt has a separate namespace so replaying the caller’s cancellation command still returns the original result. Payment reversal also uses distinct attempt IDs and refund records. When cancellation needs a refund, one commit reserves the remaining units, creates the attempt and records which attempt the worker should resume. A physical return and its restock require separately validated goods receipt.

**Payment**
```text
new ──authorize──► authorizing ──confirmed──► authorized
authorizing ──challenge──► requires_action ──lookup confirms approval──► authorized
requires_action ──another challenge──► requires_action
authorizing / requires_action ──definitive refusal or confirmed cancellation──► failed
authorized ──capture──► capturing ──confirmed──► captured
authorized ──void──► voiding ──confirmed──► voided
capturing / voiding ──confirmed no effect, authorization still live──► authorized
authorized / capturing / voiding ──processor confirms authorization expired unused──► expired
```
Merchant resolution, through `resolve`, settles an attempt that lookup can no longer decide: `authorizing` or `requires_action` moves to `authorized` or `failed`, and `capturing` or `voiding` moves to `captured` or `voided`, or back to `authorized` when the decision is that nothing happened. Only a confirmed expiry of the original approval moves a payment to `expired`. Any other expiry lookup, including a pending, unknown, mismatched, missing or declined reply, leaves the state unchanged.

One authorization and one full capture per order in v1. A free order skips payment. A challenged authorization does not return to `authorizing`: reconciliation looks up the original attempt and moves it from `requires_action` directly to `authorized` or `failed`. Capture and void compete for the same payment version before either processor call. Persist ambiguous outcomes under their pending operation and look them up by stable attempt key. An interaction challenge returns an opaque short-lived reference through a private caller channel.

**Fulfillment**
```text
pending ──allocate quantities──► allocated ──dispatch / grant──► dispatched
dispatched ──delivery / receipt──► delivered
pending / allocated ──cancel before dispatch──► cancelled
```
Use one fulfillment per shipment or digital grant. Each position in its line list must contain a slice with a positive quantity. Multiple fulfillments may reference one order line up to its ordered quantity. The per-order fulfillment limit counts every recorded shipment or grant, including withdrawn ones. At the limit, an existing fulfillment can still advance. Allocating a new ID raises `CapacityError`. A service with a higher limit can retry that command at the same order version. Atomically write fulfillment, stock consumption and order counts on dispatch. V1 records merchant-reported dispatch and delivery. It does not purchase shipping labels.

**Refund**
```text
[creation] ──reserve refundable balance──► pending ──confirmed──► succeeded
pending ──definitive refusal──► failed
pending ──merchant resolution──► succeeded / failed
```
A refund names the original payment components and the number of units to return from each. Checkout creates a component for each discounted merchandise line, one for freight when a shipping service is selected, and one for each additional tax allocation. Included tax stays within the original charge. To refund merchandise and its additional tax together, include both component IDs in the request. [Checkout charge components](../packages/checkout/src/checkout.ts)

For a component worth `minor` across `units`, the cumulative refund for `q` returned units is `floor(minor × q / units)`. Each refund pays the increase from the previous cumulative amount. Three one-unit refunds on a ten-cent line pay 3, 3 and 4 cents. On a one-cent line with two units, the first refund settles locally for zero and consumes one unit. The second pays the cent. [Partial refund tests](../packages/payment/test/payment.test.ts)

The payment service reserves all requested units and records the refund in one version-checked commit. A refund is created directly in the `pending` state. No requested or cancelled refund is ever persisted. A pending refund blocks another refund on any component it touches, even if that component has units left. This keeps its rounding calculation stable while the processor outcome is uncertain. Success moves the reserved units to the returned count. A definitive refusal, or a merchant resolution that it failed, releases them and preserves the previous count. [Refund allocation](../packages/payment/src/model.ts) · [Reservation and settlement](../packages/payment/src/payment-service.ts)

**Inventory reservation**
```text
held ──commit before expiry──► allocated ──dispatch all remaining units──► consumed
allocated ──partial dispatch──► allocated
held ──deadline──► expired
held / allocated ──release──► released
```
Track settlement per line/location slice. Each slice records its reserved quantity and counters for consumed and released units. A partial dispatch adds to the consumed counter of each named slice, and the reservation stays allocated until every slice is fully consumed. Release frees only the undispatched remainder of each slice and preserves the consumed counts, so an allocation that was partly dispatched can still release the rest. Allocated stock belongs to a placed order and has no checkout TTL. Held plus allocated cannot exceed on-hand. Free stock excludes live holds and allocations. At the exact expiry instant a hold loses the right to commit. Enforce deadlines at the store's serialization point, including in an expiry/placement race. Maintain a bounded ordered expiry index. Reclaim expired holds touching a stock key in bounded batches before accepting new holds, or return a retryable busy result and a continuation. A delayed sweeper may delay availability but cannot oversell.

## 3. Ports, adapters and conformance

Use a small set of ports. Domain packages own typed codecs and decisions over a shared persistence contract. This lets checkout compose local writes without requiring an adapter to coordinate several independently committed repositories. Provide a typed change builder for each aggregate in its owning package, shared by standalone services and composed transactions. No network, user callbacks or asynchronous work inside the atomic write. All provider calls and store methods use a required final AbortSignal.

```ts
interface Clock { now(): number; sleep(ms: number, signal: AbortSignal): Promise<void> }
interface TraceSink { record(event: SafeSpan): void }
interface Operation<I, O> { run(input: I, signal: AbortSignal): Promise<O> }

interface CommerceStore {
  load(ctx: Context, key: EntityKey, signal: AbortSignal): Promise<Snapshot | null>
  receipt(ctx: Context, op: OperationKey, signal: AbortSignal): Promise<CommitReceipt | null>
  due(ctx: Context, query: DueQuery, signal: AbortSignal): Promise<Page<EntityKey>>
  commit(ctx: Context, change: ChangeSet, signal: AbortSignal): Promise<CommitReceipt>
}
interface EventReader {
  read(ctx: Context, after: string | null, limit: number, signal: AbortSignal): Promise<EventPage>
}
interface CatalogReader {
  variants(ctx: Context, ids: readonly VariantId[], signal: AbortSignal): Promise<readonly Variant[]>
}
interface PricingProvider { quote(input: PriceRequest, signal: AbortSignal): Promise<PriceBookQuote> }
interface TaxProvider { quote(input: TaxRequest, signal: AbortSignal): Promise<TaxQuote> }
interface ShippingProvider { quote(input: ShippingRequest, signal: AbortSignal): Promise<readonly ShippingOffer[]> }
interface PaymentProvider {
  readonly retentionMs: number
  submit(input: ProcessorCommand, signal: AbortSignal): Promise<ProcessorOutcome>
  lookup(input: AttemptLookup, signal: AbortSignal): Promise<ProcessorOutcome>
}
interface WebhookKeySource {
  keys(ctx: Context, endpoint: EndpointId, keyId: KeyId, signal: AbortSignal): Promise<readonly VerificationKey[]>
}
declare class WebhookVerifier {
  constructor(keys: WebhookKeySource, clock: Clock, limits?: VerificationLimits)
  verify(ctx: Context, endpoint: EndpointId, body: Uint8Array, signature: SignatureFields, signal: AbortSignal): Promise<VerifiedDelivery>
}
```

Every request includes trusted tenant context, directly or inside its input. Domain services validate every adapter response including opaque IDs, counts, sizes, currency and scope. Export runner-neutral suites such as `testCommerceStore(factory, signal): Promise<void>` from the owning package's `/testing`. Each case gets fresh isolated state and the ability to open two clients sharing a backend. Time and faults are fixture controls, outside the production port. All applicable suites cover pre-abort, abort during wait, stable error codes, configured bounds, tenant isolation, defensive copies and cleanup.

| Port | Memory implementation | Additional required conformance cases |
|---|---|---|
| Clock | ManualClock | Exact expiry boundary, ordered wakeups, abort removes sleepers, limits, deterministic advance. SystemClock uses web timers. |
| TraceSink | MemoryTraceSink | Allowlisted attributes, bounded buffer and drop count, snapshots detached. Throwing sink fixture leaves business outcome intact. |
| Operation<I,O> | ScriptedOperation<I,O> | One result per call, bounded script exhaustion, signal propagation. Run suite against retry, timeout and trace wrappers too. |
| CommerceStore | MemoryCommerceStore | One winner on create/CAS, atomic multi-key conflict, same-key replay versus digest mismatch, validity deadline checked at commit, unique processor claims, capacity failure rolls back all writes, durable due index, lost reply after commit, isolated tenants. |
| EventReader | MemoryEventReader over the same MemoryCommerceStore | Atomic visibility with state, immutable ordered pages, reader isolation, cursor scope validation, bounded catch-up, stable event IDs across replay. |
| CatalogReader | MemoryCatalogReader | Disabled, missing and digital variants distinct, bounded batch, wrong tenant looks absent, duplicate inputs rejected. |
| PricingProvider | MemoryPriceBook | Price revision, quantity tier boundaries, expired price, missing variant, exact minor units and currency per line. |
| TaxProvider | MemoryRateTable | Included/additional, tax-exempt and zero-rated cases, freight, separate components, line and invoice rounding, wrong basis rejected by consumer. Merchant supplies fixture rates. |
| ShippingProvider | MemoryShippingTable | Zone/service matching, digital-only basket, no valid route, expiration and deterministic offer IDs, bounded response. |
| PaymentProvider | MemoryPaymentProcessor | Same attempt across concurrent calls acts once, changed parameters conflict, typed decline/challenge, capture/void race, stable replay and lookup for competing refunds, exact remaining refundable balance, definitive versus unknown outcomes, lookup after lost response, account-scoped claims. |
| WebhookKeySource | MemoryWebhookKeys | Endpoint and tenant scope, validity interval including rotation overlap, unknown/expired key, bounded candidates, lookup failure denies verification. |

Provider inputs contain bounded typed fields. For example, PriceRequest includes context, line IDs, variant IDs, quantities, currency and an opaque price-list reference. TaxRequest adds classified line bases, freight, tax location and policy version. ShippingRequest includes destination zone and physical dimensions in integer units. Ports may use opaque app-resolved address references for providers requiring a full address. ProcessorCommand is a discriminated union of authorize, capture, void and refund. Every variant carries tenant, merchant/provider account, attempt and operation key. Authorize accepts an opaque vaulted method reference and Money. Subsequent operations accept a processor reference. ProcessorOutcome distinguishes success, declined, customer action, definitive no effect, still pending and unknown.

**Decorator contract.** Each unary provider method can be bound as an Operation with its original input and result. A composed provider delegates its methods to the wrapped operations. RetryingOperation(inner, clock, policy), TimedOperation(inner, clock, timeoutMs) and TracedOperation(inner, sink) all implement run(input, signal). Retry only transient reads or confirmed idempotent writes within provider retention and the overall deadline. On an ambiguous write, reconcile before another submission. Timeout propagates cancellation and bounds the caller's wait even if an adapter ignores abort. It cannot retract an external effect. Bound outstanding abandoned calls. Guard observer exceptions and rejected callbacks. Authority and signature checks fail closed.

### Atomic writes and recovery

A ChangeSet carries one server-computed digest of canonical validated business input, an operation key, expected versions for every read dependency, proposed writes, commit-time validity bounds, due-index changes, one or more typed audit facts, and a small replay result. EntityKey is (kind, opaque ID) inside the tenant partition. OperationKey is (command namespace, target ID, client key). Use structured tuple encoding. A command replay checks its receipt **before** checking current version or expiry. Equal key and digest returns the original outcome, including its resulting versions. Different digest is an idempotency conflict. Include expected version and accepted quote identity in the digest, exclude signal, correlation, wall-clock reads and generated results. Use canonical wire amounts and SHA-256. Receipts contain safe business results or immutable version references.

Proposed storage wire types use a closed union of fact schemas in each domain. The shared store accepts their versioned envelopes. A fact codec validates each envelope before it enters a change set and again at a consumer trust boundary.

```ts
type EntityKey = Readonly<{ kind: string; id: string }>
type OperationKey = Readonly<{ namespace: string; target: EntityKey; key: Id<'command'> }>
type Guard = Readonly<{ key: EntityKey; expected: number }>
type Write = Readonly<{ key: EntityKey; schemaVersion: number; value: JsonObject }>
type DueEntry = Readonly<{ queue: string; key: EntityKey; dueAt: number | null }>
type ChangeSet = Readonly<{
  operation: OperationKey
  digest: Digest
  guards: readonly Guard[]
  writes: readonly Write[]
  validFrom?: number
  validUntil?: number
  due: readonly DueEntry[]
  facts: readonly ProposedFact[]
  result: JsonObject
}>
type CommitReceipt = Readonly<{
  operation: OperationKey
  digest: Digest
  revisions: readonly Guard[]
  eventIds: readonly EventId[]
  result: JsonObject
}>
```

Require a guard for every written key, including create-only uniqueness records. Validity uses the half-open interval [validFrom, validUntil). Assign event IDs, timestamps and revisions at commit. A persisted due entry with a null deadline removes the existing index entry. Page by (deadline, stable key) with tenant and queue bound to the cursor. Recovery restarts scans from the beginning after reaching the end so newly scheduled earlier deadlines are picked up.

The store linearizes version checks, uniqueness claims, relevant deadlines, all writes, event appends, due-index changes and the receipt as one operation. Store-authoritative time and ManualClock must agree in memory tests. A failed precondition changes nothing. Entity versions increase once per changed entity per commit. Each DomainEvent has tenant, event ID, tenant-local sequence, aggregate kind/ID/version, fact ordinal, schema version, occurredAt, correlation ID, causation/command ID, discriminant and a fact-specific allowlisted payload. A cursor is opaque and bound to its tenant/feed. At-least-once consumers checkpoint only after processing and deduplicate by tenant/event ID. A trace sink is optional. Failure to append a required audit event aborts the write.

1. Quote outside the transaction. Acceptance pins quote digest and expiry, compares cart version, locks the cart and acquires **all** physical holds in one commit. A shortage returns the affected lines with no partial lock or hold.
2. Persist a payment attempt with a stable provider key before the external call. Derive keys from tenant, provider account, checkout/payment and step. Use separate keys for authorization, capture, void and each refund. Retain a non-secret vaulted method reference through an app-controlled secure reference boundary. Replay and audit records exclude payment credentials.
3. Persist the verified processor outcome. A persistent unique claim on (tenant, processor account, external transaction ID, operation kind) prevents adopting one transaction twice. Match amount, currency, account and local attempt. A timed-out request, crash or lost response schedules lookup by the same attempt. Accept late outcomes only through the current operation's guarded transition.
4. In one local commit, validate live holds and checkout ownership, allocate stock to the order, create the unique order for this checkout, convert the cart and mark checkout complete. A paid checkout requires confirmed authorization, with capture before dispatch. If authorization succeeded after expiry, compensate by voiding, releasing holds and unlocking. If an unexpected capture is confirmed, reconcile and refund before terminal compensation.
5. Bounded tenant-scoped due scans drive recovery for abandoned attempts, expiry and compensation. Overlapping workers may run the same step. CAS and deterministic provider keys fence writes. Always persist the next recovery marker with the decision it follows. While the external outcome remains unknown, preserve the attempt and expose a pending result. After the submission window closes, recovery uses lookup only. Persistent uncertainty requires merchant reconciliation. Cart, inventory, checkout, order and payment sweeps handle due items one at a time. An abort stops the sweep. Any other failure is reported with the item ID and error code, and the page still advances. An item that cannot progress is rescheduled with a later deadline and a failure count in the same guarded commit. After a bounded number of consecutive failures, the item is parked: it leaves the due queue and is recorded as needing reconciliation. Monetary effects, checkout/order linkage and settled reservation identities retain durable uniqueness independently of the general receipt replay window.

### When a payment attempt can be submitted again

A recovery worker looks up the original attempt ID. The provider guarantees how long it remembers that ID through `retentionMs`. The service records a submission deadline, `submitBefore`, when it prepares the attempt. The default window is the shorter of 24 hours and provider retention. Checkout can shorten it to protect an expiring purchase. The provider must enforce the deadline and deduplicate concurrent submissions for the same attempt. [Payment provider contract](../packages/payment/README.md)

| Lookup result for an unresolved attempt | Recovery decision |
|---|---|
| `missing` before the submission deadline | Submit with the original attempt ID only while the local result is `pending` and submission is still enabled. |
| `missing` for a checkout authorization after its submission window closes | Mark a pending attempt failed only if lookup **started** at or after the deadline and **finished** before the recorded retention cutoff. A lookup started earlier could have missed an in-flight submission. |
| `missing` after retention expires | Do not fail the attempt: the processor may already have forgotten a successful operation. Park it for merchant reconciliation: record `attempt.parked`, move it from the recovery queue to the reconciliation queue, and settle it with `resolve`. |
| A definitive reply whose external transaction is already claimed by another attempt | Park the attempt and raise `ReconciliationRequiredError` (retry class `reconcile`). Retrying cannot settle it. |
| `pending`, `unknown`, or a lost response | Preserve the local status and schedule another lookup. |
| `challenge` | If a concurrent lookup recorded uncertainty, a pending attempt can still enter `requires_action` when the challenge arrives. Checkout returns the private continuation reference to the caller. A `missing` lookup leaves the challenge open, even if the lookup began before another worker recorded the challenge. A confirmed approval or decline can still settle that authorization. |

Before applying a definitive outcome, the service matches the tenant, account, payment ID, attempt ID, operation kind, parent reference, currency and amount against the stored attempt. A mismatched reply leaves the attempt unresolved. A mismatched expiry reply is treated as inconclusive. For a pending attempt, a concurrent lookup can record uncertainty while a definitive reply is in flight. The worker retries local settlement against the newer pending attempt using that reply, up to twice. A terminal attempt keeps its recorded result. [Outcome validation](../packages/payment/src/provider.ts) · [Recovery implementation](../packages/payment/src/payment-service.ts) · [Payment tests](../packages/payment/test/payment.test.ts)

### Proposed B2B extension for externally managed credit

An ERP or another application-selected credit authority can own the buying account’s credit limit, outstanding exposure and payment terms. For an on-account purchase, checkout needs a commitment for this order. Reading a balance and then placing the order leaves a race when two POs draw on the same credit. The authority must reserve the amount, or accept the order on equally binding terms, while enforcing the shared account limit.

Before contacting the authority, persist a stable request ID with the tenant, buying account, PO revision, accepted quote digest, amount and currency. The integration must support idempotent requests and lookup by that ID. On a lost response, keep placement pending and recover the original decision. A confirmed commitment must identify the request it covers and the terms under which the seller can ship. Place the order only while its quote, stock holds and commitment are valid. If placement becomes impossible after approval, persist work to release the commitment and reconcile it through confirmation.

The purchase-credit example persists the request in the commerce store and asks a separate credit authority for a decision. One request identity covers one tenant, buying account and PO. Its digest binds the revision, quote, amount, currency and payment terms. The SQLite authority commits the decision and available-credit update in one transaction. Replaying a declined or released PO returns its recorded state. Cancellation schedules durable release work before contacting the authority. When release arrives first, the authority retains the request ID and digest so a later reservation observes the cancellation. A recovered worker clears the work item after confirming the release or a definitive decline. PO amendments would need an explicit replacement workflow. [Request and authority contract](../examples/post-purchase/purchase-credit.ts) · [SQLite credit authority](../examples/sqlite/credit-authority.ts)

The application-owned on-account placement example commits the PO, its archived quote, its credit commitment reference and the stock allocation together. Its credit-request version guard prevents pre-placement cancellation from releasing credit after placement wins. The packaged checkout still prepares a payment authorization for a positive total, and packaged order dispatch requires full capture. The application-owned physical dispatch example checks the original ERP approval against the placed order before consuming inventory. Its durable shipment identity and dispatch event commit with the stock movement. [On-account dispatch](../examples/post-purchase/dispatch-on-account.ts) [On-account placement example](../examples/post-purchase/place-on-account.ts) If the ERP also owns invoicing, commit a durable notification with the dispatched quantities and fulfillment ID alongside the stock movement. A retry must let the ERP recover the same invoice effect. [Current checkout](../packages/checkout/src/checkout-service.ts) · [Current order gates](../packages/order/src/order-service.ts)

For a wholly undispatched PO, commerce can release the allocation and queue ERP credit release in one local commit. Dispatch and cancellation both guard the same reservation version. A partial shipment therefore keeps the commitment in place. After cancellation wins, the order stays in the cancelling state until the ERP confirms release for the original digest. [On-account cancellation](../examples/post-purchase/cancel-on-account.ts)

The dispatch exporter supports both the application-owned PO and the existing paid-order path. For an on-account PO it reads the immutable shipment slices and commitment digest directly from the dispatch event. For a paid order it uses the order snapshot. It reads each committed `order.dispatch` event and loads the exact slices for that fulfillment from the retained order. A later delivery or second dispatch leaves those slices available. The ERP receiver must atomically record the invoice effect under a unique (tenant, order ID, fulfillment ID) and acknowledge a matching replay. A conflicting payload for the same identity requires reconciliation. The app saves the returned checkpoint per tenant and feed after the whole page succeeds and retries from the saved checkpoint after a failure. The receiver must retain its uniqueness record for as long as the feed can be replayed. [Dispatch export](../examples/post-purchase/dispatch-export.ts) · [Partial shipment replay test](../examples/post-purchase/test/orders.test.ts) · [Durable SQLite receiver and checkpoint example](../examples/sqlite/README.md#replay-an-erp-dispatch-after-process-exit)

Acceptance cases for this extension include two POs competing for the last available credit, an approval whose response is lost, stock expiring before placement, and replay of a partial shipment after the ERP accepts its notification. Verify the authority’s committed exposure, local order state and shipment quantities in each case.

#### Proposed handoff for ERP-owned invoice posting

The SQLite receiver acknowledges receipt of shipment quantities. The export checkpoint records that acknowledgement. An application that displays a posted invoice needs a second piece of evidence from the ERP. A shipment may wait for billing review or be grouped with later shipments.

| Decision | Owner and evidence |
|---|---|
| Which units shipped? | Commerce commits the tenant, order, fulfillment ID and line quantities with the stock movement. The exporter verifies that the event key matches the order and fulfillment IDs before forwarding the notice. |
| Which shipments belong to an invoice? | The ERP chooses the grouping and retains the shipment references and billed quantities on the invoice. A consolidated invoice can cover several fulfillments. |
| What amount was posted? | The ERP returns its invoice ID, currency, posted totals and links to the covered shipments. Reconcile against the archived commercial terms, including the agreed allocation of discounts, tax, freight and rounding across partial bills. Surface discrepancies for reconciliation. |
| When does credit become available again? | The credit authority determines exposure as reserved credit moves to receivables and payments arrive. Commerce must keep shipment acceptance, invoice posting and payment confirmation as distinct observations. |

For example, assume a PO draws 100 from an account with 150 available and the ERP counts both open commitments and unpaid invoices against the limit. Posting 40 for the first shipment moves 40 from the commitment to receivables. Available credit stays at 50. A lost posting acknowledgement must recover the same ERP invoice reference. A second delivery of that confirmation must leave the billed quantity, receivable and available credit unchanged.

For an ERP-initiated posting, deduplicate the incoming confirmation by tenant, issuing system and its stable posting identity. Commit that identity and the local invoice reference together. For an app-initiated posting, also persist the billing request identity before submission and use it for lookup after a timeout. Acceptance tests for either integration should cover a consolidated invoice, a mismatched currency and a lost confirmation after posting. The runnable confirmation example covers one or more invoices for whole shipments on one physical PO. The application supplies the authenticated issuer and tenant. Commerce verifies each shipment against the order, prorates each archived line payable by cumulative billed quantity, and assigns freight and its additional tax to the final invoice. It commits the invoice reference and quantity changes together. Cross-order consolidation, component-level reconciliation and receivable settlement require additional integration. [Confirmation example](../examples/post-purchase/confirm-invoice.ts) [SQLite receiver](../examples/sqlite/dispatch-export.ts) · [Shipment handoff tests](../examples/sqlite/node-test/on-account-order.test.ts)

### SQLite checkout recovery

The Node SQLite example gives the checkout services one database. Acceptance commits the cart lock, stock hold, pending payment attempt and recovery work together. If the process exits at that point, the next worker can find the attempt through the due queue. If it exits after the processor authorizes payment but before SQLite records the reply, the worker needs the processor’s record of the original attempt. SQLite alone cannot establish whether the charge was authorized. The lost-response test preserves the simulated processor while reopening the database and checks that recovery places the order with one authorization submission. [Example and process boundaries](../examples/sqlite/README.md) · [Recovery tests](../examples/sqlite/node-test/checkout.test.ts)

Audit consumers use two fields on `EventPage`. A non-null `next` means another page is available. After processing all events on a page, save its `checkpoint` even when `next` is null. Pass that checkpoint as `after` when polling again so events appended later are read from the saved position. [Event reader contract and conformance cases](../packages/events/src/testing.ts)

### Security and data handling

The application authenticates the caller and resolves tenant and merchant account before constructing Context. An untrusted body, cart ID or signature key hint cannot select another tenant. Namespace every snapshot, receipt, stock key, provider request, webhook key, replay marker, event and cursor. Cross-tenant reads look missing. Reject mixed-tenant batches before any provider call. Services accept strict field allowlists at external boundaries, including nested objects. Accept only provider-issued payment tokens or vaulted method handles through the configured integration. Exclude raw PAN, CVV, track data, card forms, arbitrary metadata, headers and provider bodies from public request shapes, persisted events, logs and examples. A brand alone cannot validate token provenance. The application binds trusted tokens to the tenant/provider account before invoking payment.

safeDiagnostic(input: unknown): SafeCause returns only the enumerated error code and retry class. TracedOperation records only an enumerated outcome. Unknown strings and exception messages are dropped. Traces accept bounded low-cardinality fields. Event schemas allow only necessary facts, amounts and opaque references. Customer names, emails, addresses, vaulted tokens and raw processor payloads stay out of durable audit. Store order delivery details behind an application-controlled address reference. Sanitize errors recursively, including cause and serialization, before leaving a provider boundary.

WebhookVerifier supports one documented v1 HMAC-SHA256 envelope. Bind version, endpoint, tenant, signed delivery ID, timestamp and original body bytes with unambiguous length framing and a fixed timestamp unit (integer epoch seconds). Verify using crypto.subtle.verify and scoped, time-valid CryptoKeys before decoding JSON. Enforce a bounded read at ingress as well as the verifier's byte cap. Reject malformed/duplicate signature fields, stale/future timestamps outside skew and wrong endpoints. Merchant-specific vendor signing formats belong in app adapters using their documented byte encodings. After verification, atomically record the delivery identity and normalized effect or durable pending work. A duplicate valid delivery produces its prior outcome. A changed payload with the same signed ID conflicts. Verification alone never consumes the ID. Test old and new keys, duplicate events with different delivery IDs, and out-of-order financial notifications.

## 4. Errors, limits and performance

CommerceError extends Error and carries a stable code, retry classification and optional sanitized cause. The cause is reduced to a frozen `{ code, retry }` pair. The original message, stack and any response body are discarded. Each domain exports its own typed errors. Examples include CurrencyMismatchError, RoundingError, InvalidTransitionError, VersionConflictError, IdempotencyConflictError, InsufficientStockError, QuoteExpiredError, PaymentDeclinedError, OutcomeUnknownError, VerificationError, CapacityError and AbortedError. Fixed safe messages and bounded field codes are suitable for callers. Programmer mistakes in constructor options throw TypeError or RangeError. An already-created instance is usable. A declined payment is terminal for its attempt. A version conflict requires rereading. An unknown payment outcome requires lookup. Availability failures may be retried within limits. A capacity failure means a size, count or concurrency limit was reached; repeating the same input does not help, so it is not retried automatically.

| Retry class | Codes | Caller action |
|---|---|---|
| `retry` | `transient` | Retry the same command within the deadline. |
| `reload` | `conflict` | Reread the current version, then decide again. |
| `reconcile` | `timeout`, `internal`, `reconciliation` | The outcome is unknown, or automatic recovery has stopped (`reconciliation`). Look up the original operation, or have a merchant resolve it, before acting again. |
| `never` | `invalid`, `capacity`, `verification`, `insufficient_stock`, `idempotency`, `expired`, `closed`, `currency`, `aborted` | Do not retry the same input. |

Any thrown value that is not a CommerceError is reported as `internal`. `safeDiagnostic(error)` returns the same `{ code, retry }` pair for any value. `RetryingOperation(inner, clock, policy)` takes `{ attempts, baseMs, maxMs }`, defaulting to 3 attempts, 100 ms and 1 s. Attempts range from 1 to 10, and a bare number sets attempts alone. It retries only errors in the `retry` class and doubles the delay from `baseMs` up to `maxMs`. It reports a non-CommerceError failure as `internal`.

Proposed configurable defaults follow. Validate limits once in constructors, including coherent combined limits. Pure transforms take a validated optional limits argument where needed. Enforce bounds before allocation, parsing, sorting or external calls.

| Surface | Default |
|---|---|
| IDs / currency amounts / rational operands | 128 ASCII bytes per opaque ID, 24 decimal digits per stored minor amount, 18 digits per rate operand. Intermediate products use separately bounded bigint arithmetic. |
| Basket / pricing | 100 lines, quantity 9,999 per line, 32 rules, 8 tax components per line, 16 shipping offers, one currency. Quote TTL 5 min. |
| Inventory | 100 distinct stock keys per hold, 15 min hold TTL, 100 expirations per sweep, 1,000 live hold slices per stock key. Cart TTL 24 h. |
| Atomic unit | 512 touched entities, 512 audit facts, 1 MiB encoded change set, 128 KiB per snapshot, 8 KiB per audit fact. Reject before any effects, including for oversize provider responses. |
| Reads / receipts | Page 50, maximum 200 per call, one bounded page per recovery call. General replay window 7 days. Long-lived financial/business uniqueness survives receipt expiry. |
| Memory adapters | 10,000 records per collection and 32 MiB total per instance, tenant quota 2,000 records by default. Reject writes atomically on capacity. Never evict audit, unsettled attempts or live holds to admit work. |
| Execution | 5 s per provider call, 15 s total per invocation, up to 3 eligible attempts, backoff starting at 100 ms capped at 1 s. 16 concurrent calls, 64 waiting, 256 pending timer waits. Resume durable work in a later invocation. |
| Security / observability | 256 KiB webhook body, 2 KiB signature fields, 2 candidate keys, 300 s skew, delivery dedup at least 24 h and longer than accepted replay window. JSON depth 12, 2,048 fields/items total. 256 trace records. |

All limits have overrides. Each bound rejects or paginates explicitly. Owned timer, buffer and adapter resources provide idempotent close(signal?: AbortSignal) and [Symbol.asyncDispose](): Promise<void> delegating to close. The language disposal hook takes no caller signal and uses an internal bounded shutdown signal. Close clears timers and waiters. Services borrow injected resources unless ownership is explicitly transferred. No module singletons or unbounded caches.

Pricing and cart totals accumulate integer amounts in a single pass over normalized lines. Index variants and quantities once. Only remainder ranking needs a per-bucket ordering step, O(n log n). Promotion work is bounded by rules × eligible lines. Bound scratch storage by basket and component limits. Benchmark 1, 10 and 100 lines, worst-case ties, maximum rule count and repeated edits, with fixed inputs and separate provider time. Record bundle size and time/allocation baselines before setting regression cutoffs. Avoid per-line network calls, repeated array spreads and full audit-history scans on mutation.

## 5. Workspace and verification

Follow tokenfold's checked-in implementation. Keep packages/* and examples/* in a private ESM workspace. Each package has a manifest, composite tsconfig, src/index.ts, one class per module, test/*.test.ts and a README with a runnable example. Expose src/testing.ts only where the package ships a suite. Development exports resolve to .ts. Packed exports resolve to dist/*.js and dist/*.d.ts. Use workspace:* for internal dependencies and only public package exports. Generated JS stays out of version control.

Copy pnpm 10.34.5, Node >=24, strict catalog, frozen lockfile in CI, minimumReleaseAge 4320 minutes, trustPolicy no-downgrade, strictDepBuilds true and the esbuild/workerd build allowlist. Use tokenfold's five dev pins through catalog: TypeScript 7.0.2, @types/node 24.19.4, Biome 2.6.9, esbuild 0.28.2 and workerd 1.20261128.1. Copy tsconfig.base.json and biome.json along with root build references and test config. Use ES2024, DOM libraries and empty ambient types in package source, erasable syntax, isolated declarations, explicit public return types, strict unchecked-index and optional-property checks, .ts relative imports, ESM named exports, sideEffects false. No enums, namespaces, parameter properties, any, platform imports/globals, import-time work or platform adapters. Classes keep #private state and readonly public fields. Pure transforms are functions. All external I/O is injected. No component opens its own store or makes ambient network calls.

| Gate | Acceptance |
|---|---|
| Static and size | pnpm format, pnpm check (Biome, build and test type-check, portability and root project reference coverage), separate pnpm size using neutral ES2024 esbuild + gzip. Include every declared entry in size checks. Validate manifest adjacency against the approved graph. |
| Unit and exhaustive small cases | node:test and node:assert/strict in test files. Test every allowed transition, all disallowed state/action pairs, limits at boundary ±1, abort, close/dispose and clock boundaries. |
| Property tests without extra dependencies | Seed a small deterministic test-only generator. Compare generated prices, signed ratios and allocations with an independent bounded exhaustive integer oracle. Generate 0/2/3/4-decimal currencies, ties, mixed rates, tax-inclusive lines, capped discounts, partial refunds, permutations and operand limits. Check conservation, sign symmetry where appropriate, per-line caps, stable tie-breaks, round-trip wire encoding and whole-quote totals. Print seed and smallest failing case found by bounded reduction. |
| Concurrency and recovery | Use barriers and ManualClock. Race last-unit holds, accept/expire, stale cart edits, capture/void, refund/refund, duplicate and reordered webhooks. Inject faults immediately before and after each local commit and external effect. Restart services over shared state. Assert one economic effect, ordered events, reconciled ledger and no leaked holds. |
| Coverage | pnpm coverage on Node, aggregate minimum 95% lines, 90% branches, 90% functions, with tokenfold's test/node_modules exclusions. Require it for phase exit. The reference CI defines the command in package.json and runs check, size and test as separate steps; add the coverage invocation to the commerce check job. |
| Runtime and distribution | pnpm test on host. pnpm test:all runs identical sources in Compose on Node 24, Node 26, Bun and Deno. Copy reference images and read-only, network-disabled test mounts. pnpm test:dist builds, packs, installs tarballs in a clean consumer, imports every public entry, type-checks it, and runs behavioral smoke tests on Node, workerd and headless Chrome. pnpm test:dist:runtimes exercises the same installation on the four Compose runtimes. |

Adapt scripts/check-portability.ts, check-size.ts, check-dist.ts and dist-smoke/ to commerce names, budgets and scenarios. Exercise money wire round-trips, a tiny checkout using memory adapters, webhook verification and at least one third-party-style conformance consumer from packed imports. Preserve source and packed-package checks across phases. Tokenfold's current root builds with tsc -b, uses Deno --allow-read, and invokes size separately. Its older design mentions Changesets, but its root manifest does not install it.

## 6. Delivery order and exit criteria

Each phase must pass the applicable static, source-runtime, packed-runtime, size and coverage gates for everything shipped so far.

| Phase | Deliverable after approval | Additional exit criterion |
|---|---|---|
| 1. Foundations | Scaffold, util, money, events | Pack and import each entry on all target runtimes. Seeded arithmetic conserves minor units. Two clients racing a multi-key commit leave one receipt, one event set and no partial state. |
| 2. Quotes | catalog, promotion, tax, shipping, pricing | Two independently composed providers pass the same contract using a memory implementation and a wrapped instance. Golden baskets cover inclusive/exclusive tax, freight, expiring prices, tied pennies and maximum basket size. Record performance baselines. |
| 3. Cart and inventory | cart, inventory | Stale line edits fail as a batch. Last-unit, expiry and multi-location races conserve stock. A mixed physical/digital cart holds only required units. |
| 4. Financial boundary | payment, security | Lose the processor response, rotate the webhook key, restart and replay the delivery. End with one financial effect. Concurrent partial refunds reconcile to the original capture. Diagnostics pass PII/token canary tests. |
| 5. Post-purchase | fulfillment, order | Two partial shipments reconcile to order quantities, concurrent dispatch cannot double-consume, and cancellation settles outstanding financial and stock obligations. Historical quote still reproduces original tax and discount allocations. |
| 6. Checkout | checkout, examples/checkout, final consumer smoke | Complete a priced order, a free digital order, a challenge and a compensation after hold expiry. Crash at every boundary, resume without double charging, and verify cart, stock, payment, order, receipt and audit agree. All release gates pass on packed artifacts. |

## 7. Reference decisions and approval

| CommerceWorker reference | Carry forward | Deliberate change and reason |
|---|---|---|
| domain/src/events.ts and store/src/exec.ts | Stable event ID and same-transaction append, guarded multi-write rollback | Omit CMS event payloads, Drizzle, D1 and SQL batch types. A portable change set can be committed by an app-owned backend. |
| cart/src/cart-ticks.ts and ports/src/commerce/carts.ts | Detect stale multi-line changes and expiry racing closure | Omit UI selection, React views, agent state and cart index projections. Fresh line identity fixes the reused-ID hazard at the source. |
| ports/src/commerce/{checkouts,inventory}.ts | Owner-scoped reads, optimistic checkout writes, step-keyed settlement, digital goods bypass stock | Make tenant explicit everywhere, enforce TTL at commit and reserve a checkout batch all-or-nothing. Keep forced failures in test fixtures. |
| ports/src/commerce/{pricing,payments}.ts | Stable operation identity, price revisions, exclusive processor claims, guarded capture/void | Keep price/currency/account information typed. Exclude floating FX, broad customer records, Stripe-specific types and provider messages in errors. |
| security/src/principal.ts and ports/src/commerce/outbox.ts | Bind signatures to context, time-limit keys and track delivery identity | Exclude Worker gateway headers, shared development secrets and global key caches. Keep inbound verification and committed deduplication separate. |
| redaction/src/index.ts and telemetry/src/metrics.ts | Prevent credential leakage, constrain metric labels and isolate observer failures | Use positive field allowlists. Exclude free-text logging, credential-bearing URLs, Analytics Engine bindings and app route labels. |

**Decisions requested together**

1. Which registry should the `@commerceworker` packages target? Proposed license is MIT, following tokenfold.
2. Approve the shared tenant-local atomic store contract? This requires the app's chosen backend to atomically commit stock, cart, order, receipts and events for placement. For decisions owned outside that transaction, use the recovery guarantees in [Who owns each decision](#who-owns-each-decision).
3. Approve the v1 business scope? Proposed scope is single-currency quotes, configured inclusive/exclusive taxes and component rounding, deterministic fixed/percentage promotions without global redemption quotas, one full capture, partial refunds, multiple shipments and full pre-dispatch cancellation. Defer FX, split tender, partial capture, returns logistics, label purchase and production provider adapters.
4. Approve the proposed limits, entry budgets and retention assumptions? A merchant chooses tax policy and supplies rates, account configuration, address resolution and durable retention. The memory implementations are bounded references. Production adapters must preserve audit and durable financial uniqueness.
5. **Dependency requests: none.** No external runtime or peer dependency is proposed, including jose, the MCP SDK or quickjs-wasi. The five dev tools listed above are the complete proposed external toolset. Property tests use deterministic TypeScript generators and Node's built-in assertions. No property library, ORM, vendor SDK or release-management tool needs approval.

The package names, manifests and examples in this workspace use `@commerceworker`. The decisions above remain recorded for owner review.

Checkout verifies the complete inventory hold against guarded stock snapshots and verifies the payment preparation against the requested components before merging either change. Order placement confirms authorized payments with the processor and guards the observed payment version. Tax quotes echo the selected zone and service.
