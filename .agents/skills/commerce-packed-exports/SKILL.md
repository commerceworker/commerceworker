---
name: commerce-packed-exports
description: Change or troubleshoot a commerceworker public entry point when workspace resolution, packed declarations, or consumer runtime behavior is involved.
---

# Verify a packed export

**Use when** adding, renaming or removing an entry point, or investigating a consumer failure after workspace checks pass. For a new package, start with `commerce-new-package`. Registry publishing and deployment are outside this workflow.

**Prerequisites.** Run from the repository root with Node 24+, the pinned pnpm, and workspace dependencies installed using `pnpm install --frozen-lockfile`. The host smoke suite uses workerd and a local Chrome or Chromium executable. Set `CHROME_BIN` if the harness cannot locate the executable. The final matrix needs Docker Compose and access to its daemon.

1. Read `docs/design.md` before changing the public API. Trace the intended consumer import through the package barrel and manifest. For a worked example, `packages/events/package.json` maps the main and testing entries to TypeScript in workspace `exports` and to declaration and JavaScript files in `publishConfig.exports`.
2. Check export parity and bundle size with `pnpm size`. Each public entry needs an explicit budget in `scripts/check-size.ts`. When removing an entry, remove its obsolete budget. For a size regression, inspect which dependencies the barrel pulls into the bundle.
3. Check the actual import and use case in `scripts/dist-smoke/smoke.ts`. The harness generates namespace imports from published subpaths. A consumer assertion exercises a particular named export or signature. The smoke sources are type-checked in the packed consumer and excluded from `tsconfig.test.json`.
4. Run the two commands in order.

   ```sh
   pnpm test:dist
   pnpm test:dist:runtimes
   ```

**Verification.** The first command builds, packs, installs, checks shipped declarations, and exercises Node, workerd and Chrome. The second uses that installed consumer on Node 24, Node 26, Bun and Deno. Record the first failing stage and runtime when diagnosing a failure.

**Gotchas.** The packed import probe only enumerates published subpaths. A workspace-only subpath can disappear from the probe; the parity check in step 2 catches that mismatch. For a resolution error inspect the installed manifest and declarations under `.dist-smoke/node_modules`. Make the correction in the package source, manifest or smoke fixture. Running the build cleans `.dist-smoke`, so regenerate it with `pnpm test:dist` before retrying the Docker matrix.
