# Contributing

Thank you for helping. Read [AGENTS.md](AGENTS.md) for the rules that package code follows, and [docs/design.md](docs/design.md) before changing a public API.

## Set up

Use Node 24+ and pnpm 10.34.5, then run `pnpm install --frozen-lockfile`.

## Before opening a pull request

```sh
pnpm format
pnpm check            # biome, tsc, portability
pnpm test             # Node, on the host
pnpm test:all         # Node 24, Node 26, Bun and Deno in Docker
```

When a change touches package manifests, exports, the build or anything runtime-specific, also run `pnpm test:dist` (needs Chrome) and `pnpm test:dist:runtimes`. CI runs all of these on every push.

- Add or update tests with every behavior change. A bug fix should include a test that fails without it.
- A new implementation of a port must pass that port's conformance suite from the package's `/testing` entry point.
- New external dependencies need maintainer approval.
- Update the package README and `docs/design.md` when behavior or a public API changes. `pnpm test` runs every `ts` block in a package README as a program. Mark a fragment with `<!-- readme-test: skip -->` on the line before it.

Report security issues privately as described in [SECURITY.md](SECURITY.md), not in a public issue.
