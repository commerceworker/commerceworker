---
name: commerce-b2b-on-account
description: Change or test commerceworker on-account purchase orders, external credit authority reservations, ERP dispatch export, invoice confirmation or PO cancellation in the post-purchase and SQLite examples.
---

# Work on on-account purchase orders

**Use when** changing how a PO reserves credit with an external authority, is placed and dispatched on account, is exported to an ERP, is invoiced, or is cancelled. Card-paid checkout is covered by `commerce-payment-recovery`.

**Prerequisites.** Run from the repository root with Node 24+ and workspace dependencies installed using `pnpm install --frozen-lockfile`. The SQLite tests need a writable temporary directory.

1. Read "Proposed B2B extension for externally managed credit" and "Proposed handoff for ERP-owned invoice posting" in `docs/design.md`. They define who owns each decision and the acceptance cases. This flow lives in examples; the packaged checkout still prepares a payment authorization for a positive total.
2. Find the step you are changing:

   | Step | Example | SQLite counterpart and test |
   |---|---|---|
   | Reserve and release credit | `requestCredit`, `cancelCredit` in `examples/post-purchase/purchase-credit.ts` | `SqliteCreditAuthority`, `examples/sqlite/node-test/credit-authority.test.ts` |
   | Place the PO | `placeOnAccount` in `place-on-account.ts` | `examples/sqlite/node-test/on-account-order.test.ts` |
   | Dispatch physical goods | `dispatchOnAccount` in `dispatch-on-account.ts` | `on-account-order.test.ts` |
   | Export dispatches to the ERP | `DispatchExport` in `dispatch-export.ts` | `SqliteShipmentReceiver`, `exportDispatchPage`, `dispatch-export.test.ts` |
   | Record ERP invoices | `confirmInvoice` in `confirm-invoice.ts` | `partial-invoice.test.ts` |
   | Cancel before first shipment | `cancelOnAccount` in `cancel-on-account.ts` | `on-account-order.test.ts` |

3. Persist before contacting the authority. The credit request ID and its digest bind tenant, buying account, PO revision, quote, amount, currency and terms. On a lost reply, keep placement pending and recover the original decision by lookup. Cancellation schedules durable release work before contacting the authority.
4. Guard competing actions on the same version. Dispatch and cancellation guard the same reservation version, so a partial shipment keeps the credit commitment in place.
5. Save the export checkpoint only after the whole page succeeds, per tenant and feed. The receiver must record each (tenant, order ID, fulfillment ID) once and acknowledge a matching replay.
6. Run the suites.

   ```sh
   node --test examples/post-purchase/test/purchase-credit.test.ts examples/post-purchase/test/orders.test.ts
   node --test examples/sqlite/node-test/credit-authority.test.ts examples/sqlite/node-test/on-account-order.test.ts examples/sqlite/node-test/dispatch-export.test.ts examples/sqlite/node-test/partial-invoice.test.ts
   ```

**Verification.** Cover the design's acceptance cases: two POs competing for the last available credit, an approval whose reply is lost, stock expiring before placement, and replay of a partial shipment after the ERP accepted it. Check the authority's committed exposure, the local order state and the shipped quantities in each case.

**Gotchas.** Shipment acceptance, invoice posting and payment confirmation are separate observations; don't infer one from another. A replayed declined or released PO returns its recorded state rather than a new decision. PO amendments, cross-order consolidated invoices and receivable settlement are not implemented; the design marks them as needing further integration.
