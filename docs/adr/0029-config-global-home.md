# ADR-0029: global configuration in the ASTRO home

- Status: accepted
- Date: 2026-11-06
- Issue: #401
- Related decisions: ADR-0019, ADR-0028, I-01, I-03, I-11, I-17

## Context

`astro.config.json` is project config; providers and trust also need to survive across projects. The legacy stores split this data into files in the home, without a single precedence for the effective configuration.

## Decision

Use `$ASTRO_HOME` (default `~/.astro`) for `config.json`, `state.json` and `vault.json`. `config.json` holds preferences and providers without secret values; `state.json` holds per-path trust and migration markers; `vault.json` remains the only file with secret values.

Resolve defaults < global config < project config (`astro.config.json` or `--config`) < flags/env. `--config` selects only the project layer. `--no-global-config` and `ASTRO_NO_GLOBAL_CONFIG=1` ignore the global layer.

Merge objects deeply; arrays replace, except `models`, merged by `provider/id` with project precedence; scalars replace. Each layer's schema applies before the merge for the `model`/`profile` XOR and for repeated `models`; every model points to a provider declared in the combined layers.

Reject widening of tools, permission mode, execution limits and budget declared globally (`budget.limitUsd`, `budget.hardCeilingUsd`, `budget.scope`, `budget.onExceed`, `team.projectBudgetUsd` and `quota`). Cap of a named agent (#548): the named agent's `tools` stay within that same agent's global tools; without it, within the main agent's effective allowlist — the project does not widen the global's, but may declare its own when the global is silent, and the named agent never exceeds what its own run allows —; with no tools in either, within the D-07 default. The named agent's `permission` is only compared with that same agent's global `permission` (D-28; absent = `full`); the main agent does not declare `permission`. The `agents.<name>.maxSteps` cap is that same agent's global cap, otherwise the main agent's cap (`BASELINE_MAX_STEPS` when the global does not declare one). Named agents declared only in the project follow the same rule. Execution limits (#473): `agent.maxSteps` (main and named) cannot exceed the global cap, or the built-in default (`BASELINE_MAX_STEPS`) when the global does not declare one; the project can always reduce it. `effort` is user policy: the project layer cannot declare it (not even to turn it off), because the default is off and the project would enable auto-escalation or raise caps. The quota domain is policy: when the source domain of a provider the project declares (same id or reuse of the global reference) has a limit in `quota`, the spend stays in a domain with a limit declared in the global layer — a limitless domain passes enforcement (which cuts per domain) and swapping would fragment the account's counter. The destination's limit must be in the global layer: a project-only limit does not count, because the project can raise it. The rule applies only to what the project declares: `config.json` and `providers.json` disagreeing about the same account's domain is user divergence, not a project error.

The project also cannot change the endpoint of a global provider inheriting the global credential, nor reuse a globally declared credential reference at another endpoint (global config or `providers.json`): the reference is reserved by the global layer and the store. The endpoint is the canonicalized URL (scheme, host, path and query) together with the provider `kind`. The comparison canonicalizes the URL, the file path and the environment variable name case-insensitively — the name is compared that way on all platforms, so behavior does not depend on the OS.

Import `providers.json` and `trusted.json` once into the new destinations, preserving the legacy files. With no config and no legacy data, loading creates no files; config is created only by an explicit confirmed action.

After the providers migration, `config.json` is also the source of truth for the TUI provider manager; `providers.json` stays preserved and receives no new edits.

## Consequences

- Gain: user preferences are reused across projects with a clear boundary for trust and secrets.
- Cost: the loader must validate the layers before running; the project cannot relax global policies.
- Cost: after migration, `config.json` is the only source (read and write); the legacy file is preserved and writing to it fails with `ProfileStoreMigratedError` pointing at the config. The active selection follows the profiles in `activeProfileId`; the TUI does not edit the config yet (next slice of #401). Import and flag are not transactional: the config is written before the flag and repeating the import is idempotent (window accepted on purpose).
- Invariants affected: I-01, I-03, I-11 and I-17.

## Rejected alternatives

- Only `astro.config.json`: repeats preferences and offers no global state.
- Writing config on first start: creates state without explicit consent.
- Moving secrets into `config.json` or `state.json`: violates I-03.
