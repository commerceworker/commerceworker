---
name: commerce-new-package
description: Add a new @commerceworker package or a new dependency between packages, covering manifest exports, project references, the approved dependency graph, size budgets and packed checks.
---

# Add a package

**Use when** creating `packages/<name>` or adding a `@commerceworker/*` dependency to an existing package. For a new entry point on an existing package, use `commerce-packed-exports`.

**Prerequisites.** Run from the repository root with Node 24+ and the pinned pnpm. The packed checks need workerd, Chrome or Chromium, and Docker Compose, as described in `commerce-packed-exports`. A new package or a new edge between packages changes the approved design and needs owner approval.

1. Read the package map in section 1 of `docs/design.md` and update it with the package's single responsibility and owner. External dependencies are not allowed without owner approval.
2. Copy the manifest shape from `packages/tax/package.json`: `"name": "@commerceworker/<dir>"`, `"type": "module"`, `"sideEffects": false`, workspace `exports` pointing to `./src/*.ts`, `publishConfig.exports` pointing to `./dist/src/*.d.ts` and `./dist/src/*.js`, `files`, `engines`, and internal dependencies as `workspace:*`. Include `./testing` only when the package ships a conformance suite.
3. Copy `packages/tax/tsconfig.json`. List a `references` entry for every internal dependency. Add `{ "path": "packages/<dir>" }` to the root `tsconfig.json`, or `tsc -b` skips the package.
4. Add the package and its dependencies to the `graph` object in `scripts/check-portability.ts`. The check fails when a manifest's dependencies differ from this graph.
5. Add a budget in kilobytes for each entry point to `budgets` in `scripts/check-size.ts`.
6. Lay out the source: `src/index.ts` as the public barrel, one class per module, `src/testing.ts` with memory implementations under `testing/` if the package has a port, `test/*.test.ts` using `node:test` and `node:assert/strict`, and a `README.md` with a runnable example.
7. The dist harness generates an import of every published entry. For behavior that consumers depend on, add an assertion to `scripts/dist-smoke/smoke.ts`.
8. Link the workspace and run the checks.

   ```sh
   pnpm install
   pnpm format
   pnpm check
   pnpm size
   pnpm test
   pnpm test:dist
   ```

**Verification.** `pnpm check:portability` reports no missing root reference, wrong package name or graph mismatch. `pnpm size` lists every entry under its budget. `pnpm test:dist` imports the new entries on Node, workerd and Chrome.

**Gotchas.** `pnpm check` runs the portability check over `src` and `testing`, so a memory implementation may not use `node:*` either. `scripts/check-size.ts` fails both for an entry without a budget and for a budget without an entry. Tests and examples import other packages through their public names such as `@commerceworker/tax/testing`, never through relative `src/` paths.
