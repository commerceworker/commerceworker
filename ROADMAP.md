# Roadmap

What is planned, in rough order. Each item has a GitHub issue under its milestone; follow those for progress and to comment on a design before it is built. Plans change: a shipped version's notes are in the [changelog](CHANGELOG.md).

## 0.1: First release

- Publish every package to npm under `@commerceworker`, with provenance, from a GitHub release.
- [Getting started](docs/getting-started.md): one purchase from an empty cart to a placed order.
- [Concepts](docs/concepts.md): tenants, commands, the store, recovery and errors.

## 0.2: Connect real systems

- A guide to implementing the store on your own database, using the conformance suite.
- A guide to writing a payment provider adapter.
- A PostgreSQL store example that passes the store conformance suite.
- A payment provider adapter example for a real processor.

## 0.3: After the sale

- Returns: record a validated goods receipt, restock what can be sold again and refund the returned units.
- Partial capture: capture part of an authorization, and capture more than once, for orders that ship in parts.
- Cancel the undispatched part of an order that has partly shipped. Today only an order with nothing dispatched can be cancelled.

## Later

Not scheduled. Open an issue if you need one of these.

- Quotes in one currency, paid in another.
- Splitting one payment across several methods.
- Buying shipping labels from a carrier.
- Promotions with a limited number of uses across all buyers.
