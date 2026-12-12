---
name: commerce-money-property-tests
description: Write seeded property tests with an independent oracle for commerceworker money arithmetic, rounding, allocation, discounts, tax apportionment and quote totals.
---

# Test money arithmetic with a seeded oracle

**Use when** changing `@commerceworker/money`, promotion arithmetic, tax apportionment, quote totals or any code that splits or rounds minor units, including invoice proration.

**Prerequisites.** Run from the repository root with Node 24+ and workspace dependencies installed using `pnpm install --frozen-lockfile`.

1. Read the existing tests that set the pattern: `packages/money/test/money.test.ts` checks `roundRatio` against an exhaustive oracle and `allocate` against 500 seeded cases; `packages/promotion/test/promotion.test.ts` and `examples/quotes/test/quotes.test.ts` do the same for discounts and whole quotes.
2. Use the repository's deterministic generator with a fixed seed. Never use `Math.random`.

   ```ts
   let seed = 4369;
   const draw = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
   ```

3. Write the oracle independently of the code under test. Do not call `allocate` or `roundRatio` inside it. Keep generated operands small enough that a `Number` oracle stays exact, or compute it in `bigint`.
4. Cover the cases section 5 of `docs/design.md` requires: currencies with 0, 2, 3 and 4 minor digits (for example `JPY`, `USD`, `KWD`, `CLF`), ties under each `Rounding` mode, negative totals for refunds, mixed rates, tax-inclusive lines, capped discounts and permuted inputs.
5. Assert properties as well as values: conservation of minor units, the same result for reversed shares (see the `allocate` test), no line above its cap, `encodeMoney` and `decodeMoney` round trips, and line totals that sum to the quote total.
6. Put the seed and iteration in each assertion message, as `money.test.ts` does with `seed=4369 iteration=${iteration}`, and run the suites.

   ```sh
   node --test packages/money/test/money.test.ts packages/promotion/test/promotion.test.ts examples/quotes/test/quotes.test.ts
   pnpm coverage
   ```

**Verification.** A failure message names the seed and iteration so the case can be replayed. Changing the seed and rerunning locally still passes.

**Gotchas.** Section 5 of `docs/design.md` also asks for the smallest failing case found by bounded reduction. The existing tests print only the seed and iteration. Money values are `bigint` minor units, so mixing `Number` and `bigint` in an assertion fails with a type error. Stable tie-breaking depends on input order, so test permutations explicitly.
