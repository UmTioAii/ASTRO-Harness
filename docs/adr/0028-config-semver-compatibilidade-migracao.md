# ADR-0028: config — semver versioning, compatibility and migration

- Status: accepted
- Date: 2026-11-05
- Issue: #386
- Related decisions: ADR-0002, ADR-0019, ADR-0023, ADR-0026, ADR-0027, D-15, I-03, I-19

## Context

`astro.config.json` is project config. `version` is validated as `x.y.z` when present, but takes part in no compatibility decision; an unknown key at the **top level** is silently ignored and only some sections (`call`, `modelRouting`, `outputLimit`, `compaction`, `webSearch`) reject extra keys. Result: a new-harness config runs on an old harness with settings silently lost, and a typo goes unnoticed. ADR-0023 delegates migration/deprecation policy here; ADR-0026/0027 delegate the versioning of the new keys here.

## Decision

**Version.** `version` is the **document schema** version, semver `x.y.z`, independent of the harness version in `package.json`. Absent = `0.0.0` (legacy), accepted; `AstroConfig.version` stays `undefined` (absence preserved) and `migratedFrom = "0.0.0"`, and `doctor` suggests declaring it. The harness declares `CONFIG_SCHEMA_VERSION` (semver, target `2.2.0`) and `CONFIG_KEYS` per major, the runtime source of "known key"; the nested schema stays in `src/config.ts`.

**Semantics.** major: removes, renames, redefines a type/default, or tightens validation enough to reject a previously accepted config; minor: a new optional key or value, backwards-compatible; patch: message/fix only, without changing what is accepted. A new key lands in `src/config.ts` in the same PR as the behavior, with validation, test and a minor note.

**Order (normative).** (1) Read the raw JSON and validate only the shape of `version`; (2) if major > `CONFIG_SCHEMA_VERSION`, refuse `config_ahead_of_harness` **before** any key check; (3) check unknown keys in the **source** document against the **union** `CONFIG_KEYS(declared..supported)` — a legacy config without `version` uses the union `0..supported`, and `CONFIG_KEYS(0)` is the legacy top-level set accepted today; (4) migrate the old major in memory; (5) check the **destination** against `CONFIG_KEYS(supported)`; (6) validate the result. If the major is the supported one and the file's minor is higher, an unknown key that exists in the new minor yields an upgrade hint; a key that exists in no known minor ≤ supported stays `config_unknown_key` (the hint does not suppress typos).

**Matrix.**

| config | result |
|---|---|
| major == supported | accepted; minor/patch do not decide acceptance, only the upgrade hint |
| major < supported | migrated in memory, one major per step (`migrateVnToN+1` pure, chain tested per step); no path → `config_migration_required` |
| major > supported | refuse `config_ahead_of_harness`; never guess |
| absent (`0.0.0`) | major 0, migrated to the supported one in memory |

**Unknown keys.** In major 1, an unknown key in a fixed-shape section is `config_unknown_key`. **Free-name** containers are data only in the name; the value stays a fixed-shape section: `providers`, `agents`, `modelPool`, `mcpServers`, `quota`, `pricing`, `team.agentQuotas` and the `headers`/`env` keys. At the top level, `$schema` (string URI, never fetched) and `provenance` (shape `{registry: string, plugins: boolean}`, from `src/config-share.ts`/#255) are permitted metadata: validated, preserved by migrations, never treated as config and never a source of authorization. Migration must not rebuild the object by whitelist before the check, or the unknown key disappears — the silent loss this decision forbids.

**Security guards.** The document contains sensitive keys (`permissions.mode`, `tools.run_command.sandbox`, `budget`, `paths`). No migration step may reduce the effective value of a security key or inject a permissive default for an absent key; semantics-preserving transformations are allowed, and everything else fails `config_migration_required`. `security.entropyThreshold` comes from the user's flag/env, never from the project config. The allowlists (`allow-sensitive`/`allow-critical`) follow ADR-0027: **CLI flag only**, with `--i-understand` required when demanded, and never from `astro.config.json` or env. `astro config migrate` is not reachable by tool, plugin or `run_command`: the harness does not rewrite its own `sandbox`/`permissions.mode`.

**Migration.** Default in memory, no write. `astro config migrate [--config <path>]` **always** validates; already on the supported major and valid, it does not write, prints the file's `version` and exits 0; invalid → error and no write. Otherwise it runs the chain, validates source and destination and writes **once**, atomically: a temporary file in the same directory created with `wx`, 0600 on POSIX or owner-only ACL on Windows, `lstat` without following symlinks (refuses a symlink or non-regular destination), `fsync` of the temporary, `rename` with the new `version` already in the content, `fsync` of the directory; a validation failure leaves the file intact.

**Deprecation.** The runtime registry `DEPRECATED_CONFIG_KEYS` (not JSDoc) feeds the once-per-load warning and `doctor`; the key stays valid in the minor where it is announced and is removed only in the next major, with a `CHANGELOG` entry.

**Scope.** Only `astro.config.json` (including `--config`). User stores (`providers.json`, `trusted.json`, `vault.json`) have their own format and stay out; if they gain a version, their own ADR. Persisted data keeps the integer (ADR-0002), not semver.

**Errors.** `config_ahead_of_harness`, `config_migration_required`, `config_unknown_key` and `version` validation are `ConfigError`s, with a message in Portuguese citing the key, the destination major and the available migration (never suggesting removal), the expected `version` format (never the raw value) and no secret (I-03); the refusal exits before the run, with exit ≠ 0 (not an I-19 checkpoint).

## Consequences

- Gain: an incompatible config fails loudly instead of losing settings; typos become visible; migration is reproducible and testable per step.
- Cost: an old harness refuses a new config (intentional); strict validation in fixed-shape sections is a major-1 change; `astro config migrate`; chain maintenance.
- Invariants affected: I-03 (message); I-11 does not apply (config is a user path).

## Rejected alternatives

- Ignore unknown keys (status quo): silent loss of configuration.
- Integer `schemaVersion` in the config: loses the additive compatibility the config already uses; the integer stays for persisted data (ADR-0002).
- Always writing the migration on load: a surprise write to a versioned file.
- Accepting a newer config with a warning: undefined behavior per key.
- Per-section versions: multiplies majors and does not solve document compatibility.
