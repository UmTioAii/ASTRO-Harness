# Config parity: CLI, TUI and REPL

Goal: one effective configuration; each setting has an owner and a file, and no surface keeps a parallel config store. Answers D-CFG2 and Q-10 (#453); the decision is in D-31.

| Covers | Does not cover |
|---|---|
| Precedence, authority per setting, what each surface reads/writes, the Q-10 answer and store migration | Implementation (gaps at the end), budget semantics (`ADR-0013`) and permission semantics (`ADR-0027`/D-24) and registry-based sharing (`config push/pull`) |

## External reference

Compared with an external reference harness: its core discovers a single config (with system/global/explicit/project precedence) and each client keeps only local UI state.

| Reference surface | Parity | ASTRO decision |
|---|---|---|
| core config (global/project/explicit) | same | `$ASTRO_HOME/config.json` + project (`astro.config.json`/`--config`), ADR-0029 |
| client preferences (theme, tabs) | same | `$ASTRO_HOME/tui.json` (global) and `$ASTRO_HOME/projects/<chave>/tui.json` (override), UI state, disposable (#468). The last used `lastModel`/`lastProvider` are global user state in `$ASTRO_HOME/tui.json` (#1027): the TUI writes them there on every model/provider change and restores them on boot unless a flag or a declared `agent.model` wins (I-08) |
| app/desktop/web as additional clients | not applicable | ASTRO is local: CLI, TUI and REPL in the same process and on the same layers |
| CLI flags | same | ephemeral; they win the invocation, never write |
| config server/sync | not applicable | only explicit `config push/pull` via registry |

## Precedence (normative)

The layers and merge rules come from ADR-0029; this section applies the cut to the three surfaces.

| # | Layer | Origin | Who writes |
|---|---|---|---|
| 1 | code defaults | `BASELINE_LAYER` and `validateConfig` defaults | nobody |
| 2 | global | `$ASTRO_HOME/config.json` (`ASTRO_HOME`, default `~/.astro`) | user; one-time import from #459; `vault-import` of a global profile (`config.json`); TUI/REPL provider CRUD (#492/#491) |
| 3 | project | `astro.config.json` of the cwd or `--config` | user; TUI `/config` (`permissions.mode`); `config pull`; `vault-import` of a project provider |
| 4 | invocation | `--provider`, `--permission-mode`, `ASTRO_PROVIDER`, `ASTRO_PERMISSION_MODE`, `--allow-critical`/`--allow-sensitive`, `--no-global-config` | nobody; it lives only in the process |

- `--config <path>` picks the layer-3 file (default `astro.config.json`, resolved from the cwd); layer 2 still applies. `--no-global-config` applies to any command, sets `ASTRO_NO_GLOBAL_CONFIG=1` in the process and removes layer 2 (the env alone does the same); the legacy profile store is import-only since #459 and writes to it fail with `ProfileStoreMigratedError`. Neither is persisted.
- Objects merge deeply; arrays replace, except `models` (union by `provider/id`, project wins); scalars replace.
- The project cannot widen the keys covered by `assertNarrowed`: tools and agent profile, `permissions.mode`, budget, quotas, credential endpoint, `quotaDomain` and `tools.run_command.sandbox` (auto/Docker > Docker > off: the project hardens but cannot reopen the host when global forces Docker; #474). `paths` and `security` do not go through this guard; in the covered keys, a violation is an error, not an override.
- Active provider: `--provider` > `ASTRO_PROVIDER` > `activeProfileId` > provider of `agent.model`. `agent.profile` beats store/env selection; a divergent `--provider` is an error. TUI boot additionally restores the saved `lastProvider`/`lastModel` from `$ASTRO_HOME/tui.json` when no flag and no declared `agent.model` applies (#1027).
- Mode: `--permission-mode` > `ASTRO_PERMISSION_MODE` > `permissions.mode` > `ask`. The environment's ephemeral profile (`OPENAI_*`, `NVIDIA_*` or `OPENROUTER_*`) only kicks in when neither the layers (project/global) nor the store resolve provider + model, or when `ASTRO_PROVIDER` names a complete set; it is never persisted and uses `ASTRO_PROVIDER` as its only selector (#472).

## Authority per setting (Q-10)

| Setting | Persisted in | CLI | TUI | REPL | Class / why |
|---|---|---|---|---|---|
| providers and models | layers 2–3 | reads | reads + guided CRUD (provider/profile) | reads + guided CRUD (provider/profile) | shared: run contract |
| pricing, quota, paths, MCP, plugins | layers 2–3 | reads | reads | reads | shared; editing only in the file. `quota` and `team.agentQuotas` are only enforced in the `control` preset (#617); in `default` they stay declared and ignored, with a warning at load |
| `webSearch` (`provider`, `apiKeyEnv`, `baseUrl`, `fallback[]`) | layers 2-3 | reads | reads | reads | shared: run contract. Each `fallback[]` entry may declare its own `baseUrl` (same URL rules as the primary), and `custom` enters the chain only with one (#604) |
| active provider | `activeProfileId` in `config.json` (legacy store import-only since #459) | ephemeral `--provider` | screen; global profile only | `/provider use`; global only | shared; CLI-flag-only |
| turn model | `agent.model`/`modelPool` (layers 2-3) | no flag | `/model` at runtime; `lastModel` only counts without a declared `agent.model` (#497) | config only; `/model` at runtime | shared; TUI-only memory |
| `permissions.mode` | layer 3 | ephemeral `--permission-mode`/env | `/config` writes; `/mode` at runtime | `/config <chave> <valor>` writes (key/value); `/mode` at runtime | shared; TUI+REPL persistence (#558) |
| Editable knobs (`preset`, `run.maxTurns`, `run.maxRoundsPerTurn`, `budget.*`, `team.*BudgetUsd`, `permissions.mode`, `shell.default`) | project layer | reads | `/config` screen (`e`) and `/config key value` write | `/config key value` writes | Closed `EDITABLE_CONFIG_KEYS` whitelist; validates global ceilings before writing; Default keeps advanced declarations effective but makes their edits Control-only (#558/#594) |
| `shell.default` | layer 3 | reads | `/shell <shell> confirm` writes | `/shell <shell> confirm` writes | host shell, the default since #599 (ADR-0034 planned; ADR-0031 superseded); only `HOST_SHELLS` vocabulary and only a shell present on the machine (#474) |
| `shell.rules` / `shell.externalDirectory` | project layer | reads | reads | reads | host-shell policy (#599): ordered prefix rules and the external-directory decision; edited in the project file, not by `/config` |
| `agents.<name>.when` | project layer | reads | reads | reads | declarative creation (#602): closed `{ tags, provider, model }` matcher, last match wins, at most one spawn per turn through the `spawn_agent` engine; edited in the project file, not by `/config` |
| `permissions.approvalTimeoutMs` | layer 3 | reads | `/config` only prints | reads | shared; approval wait ceiling (#526) |
| trust | `$ASTRO_HOME/state.json` | asks at TTY | asks; revokes at `/config` | asks | shared; TUI-only revocation |
| terms of use | `$ASTRO_HOME/state.json` (`terms.version`/`terms.acceptedAt`, #479) | `chat` asks at boot | asks at boot; `/terms` reads | asks at boot; `/terms` reads | state: one acceptance per version, before any write; without TTY it continues with a warning |
| theme, `lastModel`, favorites, recents | UI state: global in `$ASTRO_HOME/tui.json`, per-project override in `$ASTRO_HOME/projects/<chave>/tui.json` (#468) | does not read | reads/writes | does not read | TUI-only: terminal preference |
| sessions | `$ASTRO_HOME/projects/<chave>/sessions.db` (SQLite; the `sessions/` beside it is the imported v1 JSON; #468) | no command | picker: lists/renames/deletes/resumes | lists/resumes/deletes (TTY) | shared; renaming is TUI-only |
| `--allow-critical`/`--allow-sensitive`/`--i-understand` | invocation | entry | inherits | inherits | CLI-only: the allowlist is an explicit act (ADR-0027) |
| `--artifact-root` | `chat`/TUI invocation | entry | inherits | inherits | CLI-only at entry, shared in the session |
| `config push/pull`, `providers vault-import`, `providers logout`, `doctor --fix`, `config migrate` | layer 3/2, `$ASTRO_HOME` | runs | does not expose | does not expose | CLI-only: administrative operation |
| first run / provider setup | the setup wizard (#611) runs at the terms gate, before any read: no global and no project → full wizard (profile → provider → model); global present and project absent → project mini-setup (profile + active model from global), without touching global; project present → does not run. Each layer is born once (`wx` 0600), never overwritten. Without TTY it does not ask and does not write (a warning line, defaults in memory); `astro setup` reopens and `--yes` accepts defaults in a terminal; a provider coming from the environment generates the short flow, without writing a layer | `run` requires config | opens automatic setup | error with instructions | common contract when S3 (#469) defines creation |

## Flag versus saved value (Q-10)

| Rule | Behavior |
|---|---|
| R1 | The flag wins only the invocation and never writes; on exit, the saved value returns. |
| R2 | An invalid flag (missing provider, invalid mode) fails before the run; it does not fall back to the saved value. |
| R3 | `--provider` divergent from `agent.profile` is an error; divergent env/store selection warns and is ignored. |
| R4 | Status (TUI footer and REPL line) and `/details` show the effective provider/model, not the saved selection; they do not show the origin. `run.started` audits `providerSource`/`providerSelection`. |
| R4b | The provider list shows the origin: the TUI always (`[source]`) and the REPL in `/provider list`; `/providers` shows `credentialRef`, not the origin. |
| R5 | A write to the project layer cannot widen the global (ex.: `mode: bypass` with global `ask`): the merge must fail and the file stays intact. `/config` checks the global ceiling before writing (#494). |
| R6 | `--no-global-config` removes the global config layer; the legacy profile store is already import-only since #459 and a write to it fails with `ProfileStoreMigratedError`. It does not create an alternative file. |
| R7 | Without TTY, `ask` denies and stops (#461); explicit `bypass` still applies. No surface switches the mode on its own. |

## D-CFG2: one store, not two

The TUI and the REPL **do not** create their own configuration store. The contract is to write the same files as the CLI, through a validated atomic writer: `updateConfigFile` for the project layer, `saveProfileStoreToConfig`/`updateGlobalProviderCredentialRef` for the global one (#492/#491) and `writeConfigFileAtomic` in `config pull` (#495). Divergence is a bug, not a contract. A single layer is validated as a layer: `providers`/`models` may be absent in the project file (they live in the global layer/store, ADR-0029) — the writer validates a copy with defaults injected and cross-layer references deferred to the load merge (#1004).

| File | Holds | Read by | Written by |
|---|---|---|---|
| `$ASTRO_HOME/config.json` | global config: providers, models, preferences; the provider keeps only a credential reference; `mcpServers.*.env`/`args` are screened for secrets before use, same screening as `config push` (#496/#524) | CLI/TUI/REPL | user; import from #459; TUI/REPL CRUD (#492); `vault-import --apply` (#491) |
| `astro.config.json`/`--config` | project policy | CLI/TUI/REPL | user; TUI `/config` (`permissions.mode`); `config pull`; `vault-import` of a project provider |
| `$ASTRO_HOME/state.json` | trust, `migrations.*` and the terms acceptance (`terms.version`/`terms.acceptedAt`, #479) | all | trust prompt (TTY), TUI revocation, migrations and terms acceptance (TTY) |
| `$ASTRO_HOME/vault.json` | API key secret; Codex OAuth grant (ADR-0043), with `~/.codex/auth.json` only as a read-only fallback | runtime | TUI wizard; `vault-import --apply`; `providers logout` |
| `$ASTRO_HOME/providers.json` | legacy store | import-only since #459 (`migrations.providers`), preserved byte for byte | write refused with `ProfileStoreMigratedError` |
| `$ASTRO_HOME/trusted.json` | trust legacy | only before `migrations.trust` | imported and preserved; `saveTrustedStore` with an explicit path still writes |
| `$ASTRO_HOME/tui.json` | TUI global theme and preferences (base layer) | TUI only | user (hand-edited) |
| `$ASTRO_HOME/projects/<chave>/tui.json` | project override: theme, `lastModel`, favorites, recents | TUI only | TUI only |

- TUI state is UI state, not config: absent or invalid falls back to defaults, the CLI/REPL never read it and it never beats explicit config. `lastModel` at TUI boot is only applied when the config does not declare `agent.model` and without `--provider` (#497): the declared model is never silently swapped (I-08).
- #468 moved the root of that state to `$ASTRO_HOME`: global theme with per-project override, and the legacy `.astro/tui.json` is neither read nor deleted (`docs/astro-home-layout.md`); the authority stays TUI-only.
- `activeProfileId` lives beside the providers in `config.json` (the legacy store is import-only since #459); `lastModel` is a UI hint. After `/model`, `●` (saved/active) and `in use` (session) may diverge — that is expected.
- The provider's display label lives in `providers.<id>.name` in `config.json` and round-trips through CRUD/dump (#492); in the project, the same field wins over the id in the list. A write to `config.json`/`astro.config.json` that is a symlink is refused with `config_write_denied` (#495). An invalid `config.json` makes the CRUD fail closed (nothing is written) until the layer is fixed.
- In the profile list (`/provider list` in the REPL, TUI screen), the project and the environment's ephemeral profile appear with `[source]`, but are read-only; activating is runtime-only. Only a global profile writes `activeProfileId`.

## Migration and backward compatibility

- The TUI introduces no migration of its own: it reuses the layers; `$ASTRO_HOME/tui.json` is optional and disposable, and the legacy `.astro/tui.json` stays intact unread (#468).
- #459 imports `providers.json` once into `config.json` and marks `migrations.providers`; after that the legacy file is import-only (preserved byte for byte, not read, write refused with `ProfileStoreMigratedError`).
- `trusted.json` is imported and preserved (#403); after `migrations.trust` it is no longer read, but `saveTrustedStore` does not refuse writes at an explicit path — unlike `providers.json` after #459.
- Since #459, TUI/REPL CRUD writes only `config.json` (#492); the legacy store is import-only and never a second source. The target is one: `config.json`.
- Config schema (ADR-0028/0033, #493/#594): both layers validate each source before merging; the supported target is `2.2.0` and the newest layer version wins. Absent = `0.0.0`, migrated in memory; a future major fails closed. `astro config migrate [--config <path>] [--apply]` remains the only migration writer. Unversioned/`1.x` `run.maxTurns` is refused because its old round meaning changed to turns in schema 2; `/config run.maxTurns` is the explicit opt-in. `agent.maxSteps` is a readable round alias, and `sandbox` maps to `shell.mode` only in memory: user-authored configuration is never silently rewritten.

## Implementation gaps

| Gap | Effect today | Where |
|---|---|---|
| `/config` in a project without a file | TUI creates the file at first-run (#559), so it persists; outside the TUI, the mode does not persist and S3 does not create config | #469 |

- `preset`: `simple` normalizes to `default`; omission inherits global Control, while explicit Default reverses it. Default accepts turn limits but keeps round/advanced knobs Control-only. Declared global turn/round ceilings may only be narrowed by the project; derived defaults never override declarations and omission creates no implicit global 500 ceiling. An omitted `run` derives both limits without enabling legacy loop guards; `unlimited` removes only that work ceiling (#594).

