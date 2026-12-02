# ADR-0017: Bun bundled as an optional dependency and a Node launcher

- Status: accepted; packaging revised by ADR-0018
- Date: 2026-10-29
- Issue: #219
- Related decisions: D-02, ADR-0001, ADR-0018

## Context

The `bin` pointed at `dist/cli.js` with `#!/usr/bin/env bun`. On a machine with Node/npm but no global Bun, `npm i -g @umtioai/astro-harness@alpha` installs and creates the shim, but `astro` fails with `bun.exe not recognized`. `engines.bun` is not enforced by npm; the user had to install Bun manually, which breaks the one-command install promise.

## Decision

> Packaging revised by ADR-0018: Bun now comes from the npm package `bun@1.4.2` in `dependencies`, with the same resolution order in the launcher. The consequences below describe the original decision.

- `bin.astro` points at `dist/launcher.js`, a Node launcher (`#!/usr/bin/env node`).
- Bun ships as a platform `optionalDependencies`, pinned at 1.4.2:
  `@oven/bun-<os>-<arch>` (with `-musl` and `-android` variants). npm installs only the compatible one.
- The launcher resolves, in this order: `ASTRO_BUN_PATH` → the running Bun (`bun add -g`) →
  the platform dependency's binary → `bun` on `PATH`.
- The launcher runs `bun dist/cli.js <args>` with inherited `stdio` and propagates exit code/signal.
- With no arguments on a TTY, the CLI opens the TUI; without a TTY, it prints the help.

## Consequences

- `npm i -g` works without a global Bun, including with `--ignore-scripts` (there is no `postinstall`).
- The install does not create or overwrite global `bun`/`bunx`; the runtime stays nested in the package.
- Cost: ~100 MB installed and the Bun version pinned by the ASTRO release. To change it, use
  `ASTRO_BUN_PATH` or update the dependency.
- `--omit=optional` removes the runtime: the launcher fails with an explicit instruction.
- The npm path requires Node 18+ (launcher only); on the `bun add -g` path, Bun itself runs it.
- Compiled binaries (`bun build --compile`) remain a future alternative to drop Node.

## Rejected alternatives

- Meta package `bun`: brings `postinstall` and creates global `bun`/`bunx` shims, possibly shadowing the user's Bun.
- Own downloader in `postinstall`/first run: homebrew network and extraction, more supply-chain surface, and fails with `--ignore-scripts`/offline.
- Keep only the docs "install Bun first": that was exactly the field defect observed.
