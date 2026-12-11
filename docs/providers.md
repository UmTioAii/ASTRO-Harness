# Providers, credentials and SDKs

Goal: provider configuration guide, manual credential validation and building extensions (providers and tools).

| Covers | Does not cover |
|---|---|
| Builtin providers, credentials, pricing, provider SDK, tool SDK, manual smoke | Internal session contracts (see `docs/decisions.md`) |

## Builtin providers

| Kind | Providers | Credential | Where |
|---|---|---|---|
| `openai-compat` | NVIDIA NIM, OpenRouter, Ollama/LM Studio | `credentialRef` (named env var or `vault:<credentialId>`; optional for a local provider) | `src/providers/openai-compat.ts` |
| `codex-oauth` | Codex OAuth | `~/.codex/auth.json` (read at runtime; the TUI login writes to this path) | `src/providers/codex-oauth.ts` |

Plugin kinds are accepted with a custom `kind` and a factory registered by the plugin (`src/plugins.ts`, `src/core/config.ts`).

Model cards and the `src/providers/<provider>/` layout live in `docs/provider-cards.md` (#553).

## Per-subagent accounts and fan-out (A4/A11)

Since ADR-0037 the account is no longer exclusive: each run records `agent.created`/`agent.destroyed`, the account is shared up to the limit (default 2, `spawn.maxConcurrent`; `agents.maxActive` is the run ceiling and the explicit request) and `astro locks` reports runs per account. A fallback/profile move (A7) swaps the agent's account atomically and gated, under the same limit. `spawn.parallel: true` (ADR-0008, #452) enables `task` fan-out via the `tasks` list; fan-out admits `limit - already active runs` per account and refuses the excess. With `spawn.parallel` absent, execution stays serial and a child's failure/abort does not cancel its siblings.

## Redirects (fail-closed, #442)

No provider fetch follows redirects: completion, health, refresh and login use `redirect: "error"`. A 3xx becomes a classified error (`invalid_request` on completion and refresh; `outage` on login) whose message asks for the final URL, with no retry and without resending `authorization` or tokens to another host (I-03). There is no automatic `http` to `https` upgrade: configure the final URL in `baseUrl`. Detail in the SSRF row of `docs/security-threat-matrix.md`.

## Catalog seeds and `astro models list` (#307)

`PROVIDER_CATALOG` (`src/providers/catalog.ts`) feeds the wizard (`/provider add`) and `astro models list --seeds`:

| Key | Kind | Endpoint / credential | Models |
|---|---|---|---|
| `nvidia` | `openai-compat` | `https://integrate.api.nvidia.com/v1` · `NVIDIA_API_KEY` | 10 offers verified on 2026-12-01 (#755); page/schema conflicts are explicit overrides visible in `astro doctor` and `/usage` |
| `codex` | `codex-oauth` | `~/.codex/auth.json` | `gpt-6.2-astra` (`gpt-5.5` is deprecated: retired from OAuth on 2026-10-14; a live reference fails closed with a typed error naming the date and the substitute `gpt-6.2-astra`) |
| `openrouter` | `openai-compat` | `https://openrouter.ai/api/v1` · `OPENROUTER_API_KEY` | 11 offers: `openai/gpt-4o-mini` plus the 10 models of the 7-day ranking verified on 2026-12-01 (#753); cards in `docs/provider-cards.md` |
| `openai-compatible` | `openai-compat` | set in the wizard (no fixed endpoint or key) | empty (custom model) |

`astro models list [--config <path>] [--seeds] [--json]` lists the models of the effective config (project/global/env union; the project wins on the same `provider/id`) with origin, status, tags, context and price, without reading the credential value (I-03). `--seeds` adds the four seeds; `--json` prints a single `{ models, seeds? }` payload.

### Available models in the TUI (#921)

The session adds the curated catalog of every configured provider as transient models; `/model` merges them with `config.models`, and `config.models` wins on the same ref. Selecting a transient model switches the session without writing the config. A transient catalog model carries the card facts (context, tags, tools and price). A `pricing` key may also name an active catalog model of a configured provider; the override wins over the card price.

### Provider model discovery (#921)

`src/providers/discovery.ts` reads `GET <baseUrl>/models` for an openai-compatible provider through the configured credential, with a 3s timeout and a 5min cache; Codex uses the curated list and plugin kinds fail closed with `discovery_invalid`. Failures are typed (`discovery_unavailable`, `discovery_timeout`, `discovery_invalid`) and never expose the credential or the raw provider body. An id with control characters or over 200 chars is skipped (#934), because it reaches the picker and the config. `AgentSession.refreshModels()` reads every configured provider and adds the discovered ids as session-only models, keeping the previous ids of a provider that fails; `listAvailableModels()` returns config + eligible catalog + discovered with `source`. The TUI picker calls `refreshModels()` when `/model` opens, shows the config/catalog list meanwhile, and names the `source` of the selected row.

### Available-model merge (#921)

`src/models/availability.ts` merges `config.models`, the curated catalog of configured providers and discovered ids into one list with `source` (`config`/`catalog`/`discovered`). The caller passes the catalog-eligible provider set (the same kind/baseUrl gate as the session) and the D-10 pricing table; config wins on a duplicate ref, then catalog, then discovered; config rows and catalog cards are active-only; a discovered id whose curated card is not active stays out; a discovered id uses the reported context or 8192, tags `[]`, tools false and price `n/d`. The session consumes it now; the TUI consumes it in slice 2d.

The shared `/provider add|edit` core (#629) serves the REPL, `astro setup`, and the TUI. The flow is catalog, name, endpoint, models and key; a pasted key is masked, kept out of React state and TTY history, and written through the same save/discard vault handler pair with rollback and redacted errors, while `codex-oauth` asks for the credentials file instead. In the TUI, Enter preserves the existing credential reference and explicitly emptying the field removes it; the REPL keeps its empty-input fallback.

## Global profiles and `--provider` (#201)

Profiles live in `$ASTRO_HOME/config.json` (`ASTRO_HOME` overrides); `~/.astro/providers.json` is the legacy store, mode 0600, and never stores a secret: only `credentialRef`. The schema rejects unknown fields, auth headers and a credential embedded in `baseUrl`. On first load with a valid `providers.json` and a `state.json` without `migrations.providers`, profiles are imported into `config.json` (`providers` + `models`; on key conflict `config.json` wins and models merge by `provider/id`, without duplicating; a legacy store without profiles does not create `config.json`); `activeProfileId` follows and the legacy file is preserved byte for byte. After the migration, `config.json` is the only source: the legacy store is no longer read by any loader or by the TUI, and `saveProfileStore` refuses direct writes with `ProfileStoreMigratedError` pointing at `config.json`. TUI/REPL CRUD and `providers vault-import --apply` write to this global layer via `saveProfileStoreToConfig`/`updateGlobalProviderCredentialRef` (#492/#491, `docs/config-parity.md`); the display label lives in `providers.<id>.name`. `--no-global-config` disables the global layer, including the derived store. An invalid legacy store fails with `ProfileStoreError` citing only the path, never the content (I-03).

| Precedence | Order |
|---|---|
| Provider definition | `astro.config.json` > `$ASTRO_HOME/config.json` > global profile of the same name |
| Active provider | `--provider` > `ASTRO_PROVIDER` > `activeProfileId` (legacy `providers.json` or `config.json` after migration) > provider of `agent.model` |
| Models | union; the project wins on the same `provider/id` |

## Broken references (PL-2, ADR-0041)

A missing or inactive executable model, provider, profile or credential reference fails before any provider request with `BrokenReferenceError` (`code: "broken_reference"`). The safe DTO names the known `source`, JSON `pointer`, `kind`, `reason`, an optional safe `displayRef`, and `actions = ["restore", "switch", "migrate"]`; control characters, secret-like values and opaque long-hex tokens are suppressed rather than copied into messages, causes or serialization.

Composition preserves an explicit orphan stored selection instead of silently substituting the project default. A stale lower-precedence selection hidden by flag, env or project profile remains inert; `resume` ignores stored selection and preflights the ledger identity. The next chat turn revalidates its frozen selected model, so reload cannot silently replace a vanished model. See [ADR-0041](adr/0041-provider-model-credential-lifecycle.md).

`baseUrl` must be `http(s)` and cannot embed a credential (userinfo or a `key`/`token`/`secret` query), in the project and in the store. `headers` accept only metadata (`X-Title`, `HTTP-Referer`): a name or value that looks like a credential (`Authorization`, `*api-key`, `*key`, `*secret`, `cookie`, `*token`, `Bearer sk-…`) is refused in both (I-03); use `credentialRef`. The project cannot change the endpoint (`baseUrl`/`kind`) of a global provider inheriting the global reference (`credentialRef`/`credentialsPath`), nor reuse at another endpoint a reference declared in the global layer or in the store (`$ASTRO_HOME/config.json` or `~/.astro/providers.json`): the reference only reaches the endpoint where it was declared (ADR-0029). The endpoint is the canonicalized URL (scheme, host, path and query) together with the provider `kind`. The same endpoint with the same reference is accepted — the comparison canonicalizes the URL and the file path and compares the env var name case-insensitively (same rule on every platform, so behavior does not depend on the OS); in the store, use another env var for the project's provider. The parity contract between CLI, TUI and REPL — who reads/writes each setting and what wins between flag and saved value — is in `docs/config-parity.md` (D-31, D-CFG2/Q-10).

`quotaDomain` is also policy: it says which account the provider's spend lands in. When the origin domain of a provider the project declares (same id as a global provider or reuse of the global reference) has a `quota` limit, the spend stays in a domain with a limit declared in the global layer: a domain without a limit passes enforcement (which cuts per domain) and switching would fragment the account counter. The destination's limit must be in the global layer — a project-only limit does not count, because the project can raise it. The rule applies only to what the project declares — `config.json` and `providers.json` disagreeing about the same account's domain is user divergence, not a project error.

The environment declares providers per variable set: `OPENAI_*`, `NVIDIA_*` and `OPENROUTER_*`, each with `_API_KEY`, `_MODEL` and an optional `_BASE_URL` (defaults: `https://api.openai.com/v1`, `https://integrate.api.nvidia.com/v1`, `https://openrouter.ai/api/v1`). A complete set becomes an ephemeral profile with the provider id (`openai`, `nvidia`, `openrouter`), used only for that run and never persisted. Resolution (#472): `ASTRO_PROVIDER` picks the set; without it, exactly one complete set (key + model) is used; without it and with two or more complete sets, `provider_env_ambiguous` lists the sets and nothing is chosen. An unknown `ASTRO_PROVIDER` is `provider_unknown`; pointing at an incomplete set is `provider_env_incomplete`, naming the missing variable — there is never a fallback to another set. A partial set never selects and one provider's variables never select another. The environment is a fallback: it only kicks in when the layers (project/global) and the store do not resolve provider + model — two exported sets do not break a complete config — or when `ASTRO_PROVIDER` names a complete set. If a layer already declares the same id, the declared provider wins and the environment's models do not enter (avoids sending one provider's model to another's endpoint/credential); an explicit selector on that id is `provider_env_collision`. The environment set never overwrites a saved profile nor shows in `/provider list`, and the ids `openai`/`nvidia`/`openrouter` are reserved in `add`/`edit` when the corresponding set exists in the environment (the legacy `env` stays always reserved), so the catalog preset keeps working without the exported variables. A selector pointing at an incomplete set while a same-named provider is configured becomes a warning, not an error. `ASTRO_MODEL` and `ASTRO_BASE_URL` were removed. `http://` in `*_BASE_URL` requires explicit confirmation (`ASTRO_ALLOW_INSECURE_BASE_URL=1`, dev); `https://` passes straight through. Without `astro.config.json` or a global layer, `chat`/`tui` use the default tools (`read_file`, `write_file`, `edit`, `grep`, `list_dir`, `run_command`, `question`) with `permissions.mode: ask`: ordinary reads are automatic; critical paths, writes and shell ask for approval; `run` still requires explicit config. `run_command` only runs with the Docker sandbox (ADR-0027). In the TUI with no provider, `astro` opens the providers screen before the session; adding and activating a profile still goes straight to the TUI. `chat` keeps the error asking for provider/config. In a project with `agent.profile`, a divergent `--provider` is an error (the profile decides the model); `run.started` records `providerSource` (definition) and `providerSelection` (who chose).

CRUD: `/provider add` (catalog or custom), `/provider edit <name|id>`, `/provider remove <name|id>` and `/provider use <name|id>`. In the TUI, the credential step accepts an env var name or a pasted key; the key goes to the vault and the profile stores only `vault:<credentialId>` (I-03). `/provider` opens the full screen (a add, e edit, d remove, t test, l Codex login, → models of the selected provider, enter activate, esc back); with `→`, the screen lists the provider's models with `ref status context · price` (`modelInfo` cards, or the profile's declared models as `active`), and `enter` on a model switches the session model inline (#555). The test asks for confirmation, uses the same minimal call as `providers test` and shows `ok`/error/latency. In a `codex-oauth` profile, `l` starts the device flow, shows the URL/code and writes only the credentials file (0600). The status bar shows the active provider and health (`n/d` until the first test or provider switch). `/provider use <name|id>` still switches inline. `●` marks the saved active profile and `in use:` shows the session model — the two can diverge after a `/model`. Project profiles and the ephemeral environment profile are read-only; removing a profile referenced by the project is refused.

PL-5 (#668): `/provider remove` and the TUI remove key run a guarded removal (`src/providers/removal.ts`). `preflightRemoval` reports safe blockers before any prompt — surviving model/profile references outside the provider's own defining layer, a revealed project layer shadowing the stored provider, and shared `vault:<id>` credential refs for credential targets — plus a random non-secret `operationId`. After the user confirms, `commitRemoval` revalidates turn activity, account locks, references and the credential revision synchronously under the target store lock (no await before the atomic `mutate()`), then audits `<kind>.remove.requested/.denied/.failed/.completed`; audit payloads carry only `operationId`, `target` and `reason`, never secrets, revisions or raw lock values (I-03). Credential deletion is compare-and-delete by id + `expectedRevision` (`Vault.removeExpected`) and is never cascaded from a provider removal; a failed wizard add compensates through the internal `ProfileManager.rollbackAddedProfile`, not through the interactive removal.

## Local credential vault (ADR-0019, #311)

The vault lives in `~/.astro/vault.json` (`ASTRO_HOME` overrides): directory 0700, file 0600, atomic write (`src/vault.ts`). On Windows the secret is encrypted with DPAPI via PowerShell (the secret goes only through a child-process env var, never on the command line); outside Windows the mode is `plain` 0600, accepted explicitly with a warning in `astro health` and at `chat`/`tui` start (`vaultPlainWarning`, outside the providers aggregate). Strict validation rejects unknown fields and errors cite only the path (I-03); `vault.json` is a critical path in `src/permissions.ts`; `redactSecrets` covers the whole `"secret": "..."` pair. The `Vault` class (one active credential per provider) keeps the decrypted value only in memory during use — listings and health never expose it. `credentialRef` accepts `vault:<credentialId>` besides a named env var: resolution (`src/credential-ref.ts`) reads the vault value in memory, errors name only the ref, and a missing or malformed id becomes `ConfigError` (I-03); the ledger/audit keep recording the ref, never the value. Config load refuses a ref that is neither a named env var nor `vault:<credentialId>`, naming the field and without echoing the value (it says "looks like a secret" when applicable, including a pasted secret with an env-name shape such as `AKIA…`). Env names are uppercase (`[A-Z_][A-Z0-9_]*`), same as `webSearch.apiKeyEnv`; a lowercase ref is refused at load. `astro providers health` and `providers test` resolve the same ref and show the origin in the check (`credential: vault` or `credential: env`), never the value: a missing id is a `down` check citing only the ref, a malformed ref is `down` without echoing the pasted content, and a plain vault becomes a `warn` check (outside the `provider:` aggregate).

Migration: `astro providers vault-import <provider>` (`src/providers/vault-import.ts`) is dry-run by default — it validates that the provider has an env `credentialRef` and that the value exists in the environment without writing anything; `--apply` creates the credential in the vault (`label` = env name) and swaps only the reference in `astro.config.json` (project provider) or `$ASTRO_HOME/config.json` (global profile, #491), through the existing atomic write. If the write fails, the newly created credential is removed (and the previous active one restored). The environment's ephemeral profile, kinds that do not read the vault and already-migrated refs are refused; in `--apply`, `plain` mode outside Windows requires `--allow-plain` (the dry-run already shows the warning). The output shows only refs, never the value (I-03).

## Cost and pricing

| Field | Type | Behavior |
|---|---|---|
| `price` | optional per model | Without a curated price, the ledger records `costUsd: null` and cards/lists show `n/d` — a FREE model (`:free` slug or 0/0 price, ADR-0025) shows `free` (#511 — live UI label) |
| `price.fonte` / `price.verificado` | string / boolean | Curation: keep `verificado: false` until checked at the source (live field names, kept verbatim) |
| `pricing` (global) | `Record<"provider/model-id", PriceConfig>` | Overrides the declared models' `model.price` for every cost calculation; same curation as `price` |

Calculation in `src/ledger.ts` (`estimateCost`), per 1M tokens. Price never lives in the profile (ADR-0007); the global table is the only override.

## Fallback between providers (C6)

| Field | Default | Behavior |
|---|---|---|
| `priority` | 100 | Chain order: lowest serves first; ties keep the declared order |
| `fallback` | `[]` (off) | Providers to try on failure, in priority order |
| `maxRetries` | 2 | Retries per provider beyond the first attempt; non-negative integer. Does not apply when the `openai-compat` adapter already exhausted its internal attempts |
| `retryBackoffMs` | 1000 | Linear backoff between retries (`retryBackoffMs × attempt`) |
| `timeoutMs` | 300000 | Deadline per attempt for connection, request and headers; without streaming it also covers the whole response. Exceeding becomes `network_timeout` citing the limit, the phase and `providers.<name>.timeoutMs` |
| `chunkTimeoutMs` | 900000 | Max silence between chunks of an SSE stream, including the wait for the first chunk; each chunk restarts the deadline (#475). Exceeding becomes `network_timeout` citing the limit, the inactivity and `providers.<name>.chunkTimeoutMs` |
| `streamTimeoutMs` | absent (no ceiling) | Optional total ceiling for a streaming call; never resets per chunk. Exceeding becomes `network_timeout` citing the ceiling and `providers.<name>.streamTimeoutMs` (#519) |

The three deadlines (`timeoutMs`, `chunkTimeoutMs`, `streamTimeoutMs`) are positive integers capped at 2^31-1 ms (2147483647): the config rejects anything above and the internal timer clamps to the same ceiling, so a value beyond `setTimeout`'s range never becomes a spurious ~1ms trigger (#735). An error response body whose read is interrupted by the adapter's own timer is classified `network_timeout` in the headers phase ("incomplete response"), not by the HTTP status class (#735).

Only `transient_rate_limit`, `outage` and `network_timeout` retry (D-14); hard errors go straight to the next in the chain; when the chain is exhausted, the last error surfaces. Each attempt audits `provider.failure` {provider, errorClass, attempt} and the served request audits `provider.complete` {provider, model, durationMs, attempt} plus `costUsd` when the price is known (per-entry callback; without price the field is omitted, D-10); the ledger records the actual provider that served, not the wrapper. On the direct path (no fallback), each adapter attempt audits `provider.attempt` {provider, model, attempt, durationMs, outcome, errorClass?, phase?} — no prompt, body or credential (I-03); with fallback, the event coexists with C6's `provider.failure`/`provider.complete`, which remain the chain view. On Codex the adapter has no internal retry, so `attempt` is always 1 per invocation and the chain numbering lives in C6's events. A factory failure (e.g. a missing fallback credential) does not abort the chain: it becomes `provider.failure` and the next one is tried.

Internal openai-compat retry (F2): up to 3 attempts per call, with exponential backoff (250ms → 10s) and `retry-after` capped at 15 min. The adapter's internal window (`windowMs`, default 60s, not configurable per provider today) limits only the **wait** between attempts, never an attempt's duration — a 300s timeout does not consume the window and kills the next retry. Unreachable network (`ENOTFOUND`, `EAI_AGAIN`, `ENETUNREACH`, `EHOSTUNREACH`, `ENETDOWN`) is `outage` with a 30s floor. When the adapter exhausts its internal attempts, it marks the error and C6's fallback does not repeat the call: the compound ceiling stays the internal attempts, without 3 × (1 + `maxRetries`) HTTP calls.

Each call combines run cancellation with its own deadlines (`src/providers/network.ts`): caller abort remains cancellation; its own timeout becomes `network_timeout`, never `hard_quota` (#257). The phases are separate — `timeoutMs` covers connection, request and headers, and without streaming covers the whole response; when the response is an SSE stream, the phase switches upon recognizing it and each chunk, including the first, restarts `chunkTimeoutMs` (#475), so a long healthy generation does not die at the connection limit; `streamTimeoutMs`, when declared, is the only total ceiling (#519). An own timeout is classified `network_timeout` even when run cancellation happens in the same window (#519).

Management: `bun src/cli.ts providers list` (priority and chain), `providers health` (report with priority) and `providers test <provider>` (1 real minimal call) — `src/health.ts`, `src/cli.ts`.

**Attempt capture (PL-3, #668).** Each logical provider call captures provider/model/endpoint/credential atomically in a per-turn `TurnCredentialGuard` (`RunRuntime.credentialGuard`, keyed by frozen `credentialRef` + `quotaDomain`); every same-provider retry — adapter-internal or outer C6 — reuses that capture. Credential-consuming leaves are recreated per logical call, so a credential that changes mid-turn (env, vault rotation, Codex auth file/account claim) is rejected before any fetch with `CredentialChangedError` (`auth`, `code: "credential_changed"`), which never retries and never falls back to another destination; the next turn accepts the new pair. Vault entries carry an opaque random `revision` (`randomUUID` on create/rotate; `"legacy"` until first rotation); captures stay private and redacted in JSON (I-03). Codex re-reads `auth.json` per logical call (read-only), refreshes at most once, and verifies the refreshed account claim before the request.

## Served models per turn (PL-7, #668)

Every primary completion that succeeds contributes its effective identity to an additive, ordered `servedModels: string[]` (`provider/id`) on the session-loop results, `RunReport` and `TurnResult`. `RunReport.model` / `TurnResult.model` keep the **requested** base model; `servedModels` lists who actually **served** — direct, routed, or the fallback destination that answered. Handoffs in the same multi-agent loop contribute in execution order with first-occurrence dedupe (A→B→A yields `A,B`). Auxiliary calls (compaction summarize, judge) and children created by `spawn_agent` are excluded and keep only their own ledger identity; no ledger, persisted-message or live-event schema changed. Collection validates each identity against a frozen catalog built from `RunRuntime.registry` at turn start plus the safe identifier rules (`safeReferenceDisplay`, `src/providers/references.ts`); rendering revalidates with the same safe rules, so a reload that drops a provider never erases a finished turn's served refs. Unsafe external values (opaque hex, secret-looking or control-carrying refs) are suppressed, never copied into reports or UI. REPL status and TUI `/log` show `[requested]` plus the served list: one identity in short form (`served q/b1`), several as a compact ordered summary (`served 2× q/b1 → r/c1`).

## Profile fallback (F-31)

Model pool profiles accept `fallback?: string[]` with names of other profiles. Startup validation rejects a missing profile, self-reference and cycles (the message cites the path, e.g. `p1 -> p2 -> p1`); `[]` is accepted and equals no fallback.

The `ProfileFallbackProvider` router (`src/providers/profile-fallback-provider.ts`) tries the requested profile and walks `fallback` in declared order (depth-first, without repeating a profile), rewriting `model` to each profile's model. The policy is the existing one (F-01/D-14): `auth`/`invalid_request` abort, `hard_quota` (`provider_quota_exhausted` on Codex) skips and `transient_rate_limit`/`outage` fall to the next profile after the internal retries. Each switch audits `profile.failure`/`profile.fallback`; C6's `provider.*` events carry the affected `profile`. Per the A7/S-13 rule, the destination requires a free account: the agent's lock migrates to the destination's account (`agent.identity` + `agent.lock.moved`) and an occupied destination is skipped (`profile.fallback_skipped`) before the gate, without entering the `fallbacks[]` trail; if no destination is free, the last error surfaces. The primary's credential never follows the switch — each profile uses its own `createProvider`. After a successful fallback, the run stays on the profile that served (sticky) while the agent holds that account; handoff/a new agent returns to the primary. Each profile's C6 chain follows the same account rule (`agent.lock.moved`, `provider.fallback_skipped`) and the provider that served also stays sticky for the run.

The `app` builds the router when the config declares `modelPool`. Providers are created on demand: a missing credential in one profile does not block the fallback. Each profile's chain is always wrapped by C6 (F-01 retry and `profile` in the audit); a request without `profile` follows the previous path (base model and C6 only with a declared provider fallback).

The ledger (F-31d) records the effective identity that served — `provider`, `model`, `credentialRef`, `quotaDomain` and the destination model's price — and the additive trail `fallbacks: [{profile, from_provider, to_provider, reason}]`; `profile` remains the requested profile, not the destination. Quota is checked per chain entry, in the destination domain and before the call, so `hard_quota` at the origin does not block a healthy destination. `credential.acquired` is only emitted when the provider is actually created, with the real identity; a cache hit does not acquire a credential. `run.started` carries the agent's `profile`.

`bun src/cli.ts pool health` extends `health` (F6-6): prints `{status, profiles, providers}` as JSON, with a per-profile status — `ok` when the primary provider responds, `degraded` when it is down but there is a healthy fallback in the chain, `down` when no path responds. Exits 0 only with the aggregate `ok`.

## Cheap/strong routing per agent (#58)

`agents.<name>.modelRouting` declares `cheapModel`/`strongModel` (`provider/id` active, in the same provider as the agent — an account switch requires approval). Compaction (summarization) calls with `purpose: "cheap"`; generation uses `strong` by default, and an undeclared side falls back to the agent's `model`. The router (`src/providers/model-routing.ts`) resolves the provider saved for the destination model — quota, cache and audit land on the model that served — and the ledger records the effective identity. `profile` and `modelRouting` do not combine: the pool already routes.

## Call profile per model (E1-E8, ADR-0012)

`models[].call` binds the uniform numeric `lvl` scale 0 (lowest) … 4 (highest) to each provider's parameter, without hardcoding. The number is the contract; the display label and wire value are provider-specific (ADR-0024), for example Codex maps 0..4 to `low`/`medium`/`high`/`xhigh`/`max` and excludes `ultra` — it is Codex subagent delegation, not an API effort value (#754):

```json
{
  "call": {
    "effort": { "param": "reasoning.effort", "map": { "0": "minimal", "1": "low", "2": "medium", "3": "high", "4": "max" } },
    "thinking": { "mode": "toggle", "param": "thinking.type", "on": "enabled", "off": "disabled" },
    "forbidden": ["temperature"]
  }
}
```

| Field | Behavior |
|---|---|
| `effort.param` / `effort.map` | `lvl` 0..4 → value accepted by the provider; without `lvl` it uses 2 when the model declares effort (E1); the path cannot point at a protocol root |
| `thinking.mode` | `always` sends `on`; `adaptive` sends `on` (the provider decides); `toggle` uses `on`/`off` per the choice (default `on`); `none` sends nothing (E2) |
| `forbidden` | paths removed from the body before sending and recorded in `usage["param.stripped"]` as `[{name, reason:"forbidden"}]`; protocol roots (`model`, `messages`, `input`, `stream`, `stream_options`, `tools`, `instructions`) are refused in the config (E8) |
| `call` in the session | `RunOptions.call`/`SessionOptions.call` = `{lvl?, thinking?}`; the E4/E5 automation receives `fixed` in `planEffortChange`/`applyEffortChange`, never overwriting the fixed value (E3) |
| `effort.auto` / `effort.autoJumpMax` / `effort.maxCumulativeJump` (root) | automatic escalation (M5, ADR-0024): `auto` defaults to `false` and only applies to models declaring `models[].call.effort`; on the no-progress signal it climbs up to `autoJumpMax` (1..2) per decision and up to `maxCumulativeJump` (0..4) above the baseline, never past `lvl` 4; each allowed jump and each cap/ceiling denial becomes `effort.jump` in the ledger, and a denial for an already-tried segment is silent |

`planEffortChange`/`applyEffortChange` (`src/call-profile.ts`) implement the E4/E5 rules as primitives: going down and up 1–2 levels is automatic; going up 3+ requires approval. With `effort.auto`, `planAutoJump` raises the level after the loop guard (L6, `run.noProgressSegments`) detects a no-progress segment, shrinking the delta to the `lvl 4` ceiling and to the accumulated budget; each allowed jump and each cap/ceiling denial becomes `effort.jump` in the ledger with `{from,to,delta,baseline,cumulative,allowed,reason,segment}`, without prompting (I-03), and a denial for an already-tried segment is not recorded. The lock is per run+agent: resume re-reads the last valid `effort.jump` of the same run, so caps and baseline do not reset; in multi-agent each agent has its own state and inherits only the config. `usage` records `lvl`, `effort`, `thinking` and `param.stripped` (E7); on a cache hit the `call` is not echoed, because no call was sent. Reasoning text (`reasoning_content`) is never persisted: the parser reads `content`, tool calls and usage, and only when the model card declares `reasoning` copies `reasoning_content` into a runtime-only field that becomes a turn event, never a message, ledger or audit entry (I-03, Q-08, #600). The Codex Responses adapter follows the same card gate and reads `response.reasoning_summary_text.delta` / `output_item.done` summaries per item; the final summary, including an empty one, replaces that item's deltas, and distinct items are concatenated in stream order without an added separator (#661).

Plugin providers do not receive `models[].call`; the plugin factory must read the config itself if it wants to apply effort/thinking. The fallback chain uses the destination provider's `models[]` entry when declared and, without it, does not inherit the primary's `call` (another protocol's parameter would break the call). The cache sits above the chain: changing a fallback destination's `call` only invalidates the entry after the TTL; the per-profile scope covers the profile's resolved model.

### E6 — official values re-verified (2026-10-30)

| Provider | Effort | Thinking | Source |
|---|---|---|---|
| Anthropic (4.6+) | `output_config.effort`: `low`, `medium`, `high`, `max`; default `high` (Opus/Haiku 5.5: `medium`) | `thinking.type: "adaptive"`; `enabled`+`budget_tokens` is legacy and 4.7+ rejects it | `docs.claude.com` (extended thinking / effort) |
| OpenAI (gpt-6.x) | `reasoning.effort`: `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`; default `medium` | no toggle; reasoning is model-owned. `gpt-6.2-astra`, `gpt-6.2-sol`, `gpt-6-astra` and `gpt-6.1-sol` reject `none`; the card sets `reasoningOffAllowed: false` and the built-in adapters fail an off request before the wire (#754) | `platform.openai.com` (reasoning guide) |
| DeepSeek | top-level `reasoning_effort` (official example: `high`) | `thinking.type: "enabled" \| "disabled"` | `api-docs.deepseek.com` |
| Kimi K3 (`kimi-k3.1-pro`) | top-level `reasoning_effort`: `low`, `high`, `max`; default `max` | always on, no toggle | `platform.kimi.ai` (chat completions) |
| Kimi K2.6 | — | `thinking.type: "enabled" \| "disabled"` | same |
| Kimi K2.7-code | — | always `enabled`; `disabled` returns an error | same |
| NVIDIA NIM (openai-compat) | `reasoning_effort` / `chat_template_kwargs` **when the model exposes it** (#755 cards); the `chat_template_kwargs` transport is a separate openai-compat item | model-dependent; `reasoningOffAllowed: false` blocks the off path before the wire on the built-in `openai-compat` adapter | `integrate.api.nvidia.com`; omit `call` if the model does not document the parameter |
| GLM via NIM | not verified | not verified | requires explicit config; nothing is hardcoded (E9) |

Suggested maps: Anthropic `{0:"low",1:"low",2:"medium",3:"high",4:"max"}`; OpenAI `{0:"minimal",1:"low",2:"medium",3:"high",4:"max"}`; DeepSeek `{0:"low",1:"low",2:"medium",3:"high",4:"high"}`; Kimi K3 `{0:"low",1:"low",2:"high",3:"high",4:"max"}`. The map is config, not a harness constant.

## Token counting (S-19, D-22)

`src/tokens.ts` counts messages and requests without a network call: native tokenizer registered per provider (`registerTokenizer`) or the documented 4 chars/token estimate. The result is `{tokens, source: "measured"|"estimate", tokenizer?}`; non-empty text never counts zero. `countMessageTokens`/`countRequestTokens` include content, tool calls and tool definitions; they are deterministic and read neither the environment nor secrets (I-03). `sanitize-external` and `handoff/compact` reuse `estimateTokens`; the chat `context-guard` keeps its own formula until S-17. Compaction (S-17) and the overflow retry consume this count.

## Objective judge (L4, ADR-0014, #450)

| `run.judge` | Calls | When |
|---|---|---|
| `off` (default) | none | — |
| `on` | one per completion | every completion without tool calls |
| `auto` | one per signal | first completion, checkpoint saved, resumed no-progress or previous `continue` |

Full contract (prompt, fail-safe, ceiling, audit) in `docs/adr/0014-loop-checkpoint-e-nao-progresso.md` (L4).

## Streaming (T3)

With `CompletionRequest.onToken`, `openai-compat` requests `stream: true` + `stream_options.include_usage` and consumes SSE (`data:`), aggregating content, sliced tool calls and usage. A 200 response that is not `text/event-stream` falls into the normal JSON parser (no deltas); error frames (`data: {"error":...}`) are classified by `code`/text as in the HTTP path (#554: `hard_quota`/`auth`/`invalid_request`/`outage`, never `hard_quota` from a timeout), and a stream with no frame at all becomes `ProviderError("outage")`. After the first token there is no retry and no provider/profile switch (`streamStarted`), to avoid duplicating text; cost uses the final chunk's usage (without a usage chunk, usage stays zero).

## Provider SDK (`src/sdk/provider.ts`)

Contracts: `Provider`, `CompletionRequest/Response`, `ToolDef`, `ProviderError` with `ErrorClass` (D-18). Registrable factory: `defineProviderFactory(kind, create)`. Test harness: `createMockProvider(script)` with `mockResponse`/`mockToolCall`. `Provider.complete(req, signal?)` receives the cancellation `AbortSignal` (F-06): pass it to `fetch` and do not classify abort as a provider error. At runtime, provider/profile switches in fallback and multi-agent handoff go through `approveSwap` (F-19); without it the switch stays `pending` and the run stops at a safe point. Multi-agent uses `providerFor(model)` to talk to the agent model's provider (F-31d), not the entry's.

Full example: `examples/provider-ollama/ollama.ts` (~90 lines).

## Tool SDK (`src/sdk/tool.ts`)

Contracts: `Tool`, `ToolManifest`, `ToolContext`, `ToolResult`, `ToolError`. `validateManifest` (I-12) fails early at plugin load via `defineTool`. Harness: `createMockTool`. Errors come back as a result (`toolFailure`/`toolSuccess`), not as an exception.

Full example: `examples/tool-sql/sql.ts` (~70 lines).

## Creating a provider

| Step | What |
|---|---|
| 1 | Implement `Provider.complete(req)` returning `CompletionResponse` |
| 2 | Classify failures with `ProviderError` (`transient_rate_limit`, `hard_quota`, `auth`, `outage`, `network_timeout`, `invalid_request`) |
| 3 | Read the secret from `env[credentialRef]` or `vault:<credentialId>` (I-03) — never from plaintext config |
| 4 | Wrap with `defineProviderFactory("meu-kind", create)` and export it in a plugin `definePlugin({ name, providers: [factory] })` (`meu-kind` is a placeholder, kept verbatim) |
| 5 | Test with `createMockProvider` and a mock server — no real network |

## Plugin trust (I-13)

| Entry in `plugins` | Loads? |
|---|---|
| Local path (`./x.ts`, absolute) inside the run's cwd | Only with the cwd trusted/approved in trust (#255). Untrusted folder and no TTY: warn and continue without the plugin — importing would run project code before approval |
| Remote package (`meu-plugin`, `@org/plugin`) | Only if listed in the run env's `ASTRO_PLUGIN_ALLOWLIST` (comma-separated); outside it, warn and continue without the plugin |

A relative path resolves from the run's cwd, not the process directory. A local path outside the cwd (including via symlink) is ignored: folder trust does not cover external code. A `file:` URL is treated as a remote package: it requires the env's `ASTRO_PLUGIN_ALLOWLIST` and does NOT go through cwd confinement; prefer a local path to inherit folder trust.

The loader validates the full tool manifest (I-12); a plugin tool without the required fields is ignored at load with a warn. Dispatch revalidates and denies with `invalid_manifest` (#264).

`astro config push` does not publish a config with `plugins` without `--allow-plugins`, and `pull` strips plugins from the pulled config without the same flag (the saved config records `provenance.registry`). The env is the only trust anchor a pulled config cannot change.

## Manual smoke per provider

Automated tests never call real providers. To validate real credentials, once per provider:

| Provider | Preparation | Command | `agent.model` |
|---|---|---|---|
| NVIDIA NIM | export `NVIDIA_API_KEY` | `bun src/cli.ts run "diga oi"` | `nvidia/meta/llama-3.3-70b-instruct` |
| OpenRouter | export `OPENROUTER_API_KEY` | same | `openrouter/openai/gpt-4o-mini` |
| Codex OAuth | authenticated session in `~/.codex/auth.json` | same (no key export) | `codex/gpt-6.2-astra` |

Missing variable: fails before any call, with typed error `credential_missing` (#510) - `error: credential_missing: set <VARIABLE_NAME> in the environment (provider "<id>") · export the variable in the shell or save the credential in the vault (astro providers vault-import; /provider in the TUI)` (live error message). The message cites the name, never the value. A missing vault id follows the same rule: the message cites only `vault:<credentialId>` and the next step is saving to the vault.

In the TUI, an active provider/model credential that does not resolve is detected locally before the first prompt (#616), with no network call: boot names only the ref and opens the saved provider's credential step, keeping provider and model. The pasted key goes to the vault and only `credentialRef` changes in the layer that declared the provider (project or `$ASTRO_HOME/config.json`); an env var name remains accepted and its value is never stored. Cancelling, or saving a reference that still does not resolve, exits with an actionable message and without switching identity (I-08); `--provider`/`ASTRO_PROVIDER` follow the documented precedence and non-interactive commands neither ask nor write.
