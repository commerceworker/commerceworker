# Rampart annual contract booking audit

The example records one USD annual subscription per tenant and stable contract ID. Each committee member approves a contract revision and recurring amount. The contract authority must allocate a new revision whenever any signed term changes. The example treats the full amount as recurring for one year. Finance must classify fees, amendments, renewals and new-logo ARR before using this event in a production revenue report.

## Findings

| Decision | Failure mode | Implemented control and evidence |
|---|---|---|
| Record committee decisions | Two reviewers overwrite one another, or a stale update replaces a newer decision. | Each role has a separate versioned record. Updates carry the expected role version. The portable test submits CISO and compliance approvals concurrently and subsequently books using both. |
| Accept signed terms | A missing decision, a veto or an approval from another revision, amount or tenant is accepted. | Booking loads all three tenant-scoped records, matches the terms and requires explicit approval. The portable test exercises each condition. |
| Resolve a last-minute veto | A reviewer changes a decision after booking reads it. | The booking commit guards all three versions. Decision writes guard the absence of a booking. The portable test changes procurement's decision immediately before the commit and also attempts a decision after booking. |
| Recover from duplicate delivery | A retry adds the annual amount twice. | One booking operation per tenant and contract uses the stable signed-contract reference in its digest. Concurrent identical submissions converge. Changed signature evidence conflicts. The SQLite test replays after reopening with a different delivery correlation. |

[Booking implementation](annual-contract.ts) · [Portable behavior tests](test/annual-contract.test.ts) · [SQLite restart test](../sqlite/node-test/annual-contract.test.ts)

## Production acceptance evidence still needed

| Owner | Acceptance evidence |
|---|---|
| Identity and application team | Derive the tenant and reviewer from authenticated identity. Enforce contract-specific role membership on every command, including replays. Exercise a denied role, revoked reviewer and cross-tenant request through the deployed entry point. The store accepts the context supplied by its caller. |
| Contract integration owner | Resolve the signed contract from an authoritative source. Check execution status, signer authority, immutable revision, recurring amount and stable contract identity. Handle delivery before the last approval by durably retaining pending work and reconciling it. An early booking rejection in this example creates no pending job. |
| Data platform owner | Run the store and event reader conformance suites against the production adapter. Demonstrate backup restoration and replay across the intended retention window. Restrict direct store writes and protect evidence references, receipts and audit history under the organization's access and retention policies. |
| Finance systems owner | Reconcile executed contracts with bookings. Exercise restart of the reporting consumer, committing its event checkpoint with its derived totals or deduplicating by event ID. One booking event can be delivered to a consumer multiple times. |

Run the portable and SQLite cases from the workspace root with Node 24 or newer.

```sh
node --test examples/foundations/test/annual-contract.test.ts examples/sqlite/node-test/annual-contract.test.ts
```
