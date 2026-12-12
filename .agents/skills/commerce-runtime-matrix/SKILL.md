---
name: commerce-runtime-matrix
description: Diagnose a commerceworker source test that passes on the host but fails under pnpm test:all on Node 24, Node 26, Bun or Deno in Docker Compose.
---

# Fix a runtime matrix failure

**Use when** `pnpm test:all` or the CI `runtimes` job fails while `pnpm test` passes on the host. For failures in the packed packages (`pnpm test:dist` or `pnpm test:dist:runtimes`), use `commerce-packed-exports`.

**Prerequisites.** Docker Compose with access to its daemon, and workspace dependencies installed on the host using `pnpm install --frozen-lockfile`. The containers resolve workspace packages through the host's `node_modules` symlinks and install nothing themselves.

1. Run only the failing service: `docker compose run --rm node24`, `node26`, `bun` or `deno`. The images are pinned in `compose.yaml`.
2. Check the container constraints in `compose.yaml` first. The repository is mounted read-only, the network is disabled, and only `/tmp` is writable. Deno runs with `--allow-read` only and keeps its cache in `/tmp/deno`. A test that writes outside a temporary directory, opens a socket or reads an environment variable fails here.
3. Check which files each runtime runs. Node runs `packages/*/test`, `examples/*/test` and `examples/sqlite/node-test`. Bun and Deno run only `packages/*/test` and `examples/*/test`, so Node-only APIs such as `node:sqlite` belong in `examples/sqlite/node-test`.
4. If the failure is in package source, fix the source with web-standard APIs. `pnpm check:portability` catches imports and globals, but not every behavioral difference between runtimes.
5. If the failure is in the test harness, keep using `node:test` and `node:assert/strict` and change the test so every runtime runs it unchanged. Don't add runtime-specific branches to the test or edit `compose.yaml` to work around the failure.

   ```sh
   pnpm check
   pnpm test
   pnpm test:all
   ```

**Verification.** All four services pass with the same source files, and `pnpm check` still passes.

**Gotchas.** A missing host `pnpm install` looks like a module resolution failure in every container. Run `pnpm install` on the host after adding a package. A test that depends on wall-clock time can behave differently under container scheduling; use `ManualClock`.
