# ADR-0018: Bun as the single npm dependency (`bun`) instead of platform optionals

- Status: accepted
- Date: 2026-10-30
- Issue: #219 (amendment to ADR-0017; landed in PR #245)
- Related decisions: D-02, ADR-0001, ADR-0017

## Context

ADR-0017 bundled Bun in platform `optionalDependencies` (`@oven/bun-<os>-<arch>`) and the launcher discovered the binary through its own list. Keeping that list in ASTRO's `package.json` duplicates the official package's matrix and requires a manual update on every Bun release. The npm package `bun` already publishes exactly that matrix (plus a `postinstall` to materialize the binary) and declares `bin.bun`/`bin.bunx`.

## Decision

- ASTRO depends on **`bun@1.4.2`** in `dependencies` (not `optionalDependencies`), keeping the version pinned by the release.
- The launcher resolves, in this order: `ASTRO_BUN_PATH` → the running Bun → the real binary in the platform package `@oven/bun-<os>-<cpu>` (pure optional dependency, installed without `postinstall`) → the binary from `bun/package.json` in `node_modules` → `bun` on `PATH` (#561).
- The `bin/bun` of the `bun` package is a placeholder (~450 bytes) until `postinstall` materializes the binary; the launcher discards candidates up to 1 MiB (`PLACEHOLDER_MAX_BYTES`), so restricted `allow-scripts`/`--ignore-scripts` no longer breaks the runtime — the real binary comes from the platform package. With no valid candidate, it falls back to `PATH`/`ASTRO_BUN_PATH`.
- Installing ASTRO does **not** create or shadow global `bun`/`bunx`: a nested dependency's `bin` is not linked globally by npm. ADR-0017's objection applies to `npm i -g bun`, not to this use.
- `--omit=optional` still removes the platform binaries (they are optional inside the `bun` package); the runtime no longer ships, as before.

## Consequences

- A single dependency and a single platform matrix, inherited from the official package.
- `npm i -g` keeps working without a global Bun; there is now a `postinstall` on the path (there was none before).
- `--ignore-scripts` keeps working (the real binary comes from the platform package, no scripts); only `--omit=optional` (or restricted allow-scripts **plus** `--omit=optional`) stops guaranteeing an embedded runtime — the launcher's error message points at `ASTRO_BUN_PATH` (or a Bun on `PATH`).
- D-02 now cites ADR-0018 as the runtime-dependency exception.
- The decision does not change the launcher contract (`bun dist/cli.js <args>`, inherited `stdio`, exit code/signal propagated).

## Rejected alternatives

- Keep the `@oven/bun-*` list in ASTRO: duplication and drift on every Bun release (the problem that motivated this amendment).
- Pin Bun only via `engines`/docs: already failed in the field (ADR-0017, context).
- Download the binary in our own `postinstall`: homebrew network and extraction, more supply-chain surface.
