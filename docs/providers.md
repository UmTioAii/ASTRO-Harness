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
| `nvidia` | `openai-compat` | `https://integrate.api.nvidia.com/v1` · `NVIDIA_API_KEY` | `meta/llama-3.3-70b-instruct` |
| `codex` | `codex-oauth` | `~/.codex/auth.json` | `gpt-5.5` |
| `openrouter` | `openai-compat` | `https://openrouter.ai/api/v1` · `OPENROUTER_API_KEY` | `openai/gpt-4o-mini` |
| `openai-compatible` | `openai-compat` | set in the wizard (no fixed endpoint or key) | empty (custom model) |

`astro models list [--config <path>] [--seeds] [--json]` lists the models of the effective config (project/global/env union; the project wins on the same `provider/id`) with origin, status, tags, context and price, without reading the credential value (I-03). `--seeds` adds the four seeds; `--json` prints a single `{ models, seeds? }` payload. Discovery `GET /models` on the endpoint is a separate delivery, outside this front.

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

The environment declares providers per variable set: `OPENAI_*`, `NVIDIA_*` and `OPENROUTER_*`, each with `_API_KEY`, `_MODEL` and an optional `_BASE_URL` (defaults: `https://api.openai.com/v1`, `https://integrate.api.nvidia.com/v1`, `https://openrouter.ai/api/v1`). A complete set becomes an ephemeral profile with the provider id (`openai`, `nvidia`, `openrouter`), used only for that run and never persisted. Resolution (#472): `ASTRO_PROVIDER` picks the set; without it, exactly one complete set (key + model) is used; without it and with two or more complete sets, `provider_env_ambiguous` lists the sets and nothing is chosen. An unknown `ASTRO_PROVIDER` is `provider_unknown`; pointing at an incomplete set is `provider_env_incomplete`, naming the missing variable — there is never a fallback to another set. A partial set never selects and one provider's variables never select another. The environment is a fallback: it only kicks in when the layers (project/global) and the store do not resolve provider + model — two exported sets do not break a complete config — or when `ASTRO_PROVIDER` names a complete set. If a layer already declares the same id, the declared provider wins and the environment's models do not enter (avoids sending one provider's model to another's endpoint/credential); an explicit selector on that id is `provider_env_collision`. The environment set never overwrites a saved profile nor shows in `/provider list`, and the ids `openai`/`nvidia`/`openrouter` are reserved in `add`/`edit` when the corresponding set exists in the environment (the legacy `env` stays always reserved), so the catalog preset keeps working without the exported variables. A selector pointing at an incomplete set while a same-named provider is configured becomes a warning, not an error. `ASTRO_MODEL` and `ASTRO_BASE_URL` were removed. `http://` in `*_BASE_URL` requires explicit confirmation (`ASTRO_ALLOW_INSECURE_BASE_URL=1`, dev); `https://` passes straight through. Without `astro.config.json` or a global layer, `chat`/`tui` use the default tools (`read_file`, `write_file`, `edit`, `grep`, `list_dir`, `run_command`) with `permissions.mode: ask`: ordinary reads are automatic; critical paths, writes and shell ask for approval; `run` still requires explicit config. `run_command` only runs with the Docker sandbox (ADR-0027). In the TUI with no provider, `astro` opens the providers screen before the session; adding and activating a profile still goes straight to the TUI. `chat` keeps the error asking for provider/config. In a project with `agent.profile`, a divergent `--provider` is an error (the profile decides the model); `run.started` records `providerSource` (definition) and `providerSelection` (who chose).

CRUD: `/provider add` (catalog or custom), `/provider edit <nome|id>`, `/provider remove <nome|id>` and `/provider use <nome|id>`. In the TUI, the credential step accepts an env var name or a pasted key; the key goes to the vault and the profile stores only `vault:<credentialId>` (I-03). `/provider` opens the full screen (a adicionar, e editar, d remover, t testar, l login Codex, → modelos do provider selecionado, enter ativar, esc voltar) — TUI key hints kept verbatim until the UI wave; with `→`, the screen lists the provider's models with `ref status contexto · preço` (live screen layout, kept verbatim until the UI wave) (`modelInfo` cards, or the profile's declared models as `active`), and `enter` on a model switches the session model inline (#555). The test asks for confirmation, uses the same minimal call as `providers test` and shows `ok`/error/latency. In a `codex-oauth` profile, `l` starts the device flow, shows the URL/code and writes only the credentials file (0600). The status bar shows the active provider and health (`n/d` until the first test or provider switch). `/provider use <nome>` still switches inline. `●` marks the saved active profile and `em uso:` shows the session model — the two can diverge after a `/model`. Project profiles and the ephemeral environment profile are read-only; removing a profile referenced by the project is refused.

PL-5 (#668): `/provider remove` and the TUI remove key run a guarded removal (`src/providers/removal.ts`). `preflightRemoval` reports safe blockers before any prompt — surviving model/profile references outside the provider's own defining layer, a revealed project layer shadowing the stored provider, and shared `vault:<id>` credential refs for credential targets — plus a random non-secret `operationId`. After the user confirms, `commitRemoval` revalidates turn activity, account locks, references and the credential revision synchronously under the target store lock (no await before the atomic `mutate()`), then audits `<kind>.remove.requested/.denied/.failed/.completed`; audit payloads carry only `operationId`, `target` and `reason`, never secrets, revisions or raw lock values (I-03). Credential deletion is compare-and-delete by id + `expectedRevision` (`Vault.removeExpected`) and is never cascaded from a provider removal; a failed wizard add compensates through the internal `ProfileManager.rollbackAddedProfile`, not through the interactive removal.

## Local credential vault (ADR-0019, #311)

The vault lives in `~/.astro/vault.json` (`ASTRO_HOME` overrides): directory 0700, file 0600, atomic write (`src/vault.ts`). On Windows the secret is encrypted with DPAPI via PowerShell (the secret goes only through a child-process env var, never on the command line); outside Windows the mode is `plain` 0600, accepted explicitly with a warning in `astro health` and at `chat`/`tui` start (`vaultPlainWarning`, outside the providers aggregate). Strict validation rejects unknown fields and errors cite only the path (I-03); `vault.json` is a critical path in `src/permissions.ts`; `redactSecrets` covers the whole `"secret": "..."` pair. The `Vault` class (one active credential per provider) keeps the decrypted value only in memory during use — listings and health never expose it. `credentialRef` accepts `vault:<credentialId>` besides a named env var: resolution (`src/credential-ref.ts`) reads the vault value in memory, errors name only the ref, and a missing or malformed id becomes `ConfigError` (I-03); the ledger/audit keep recording the ref, never the value. Config load refuses a ref that is neither a named env var nor `vault:<credentialId>`, naming the field and without echoing the value (`parece um segredo` — "looks like a secret" — when applicable, including a pasted secret with an env-name shape such as `AKIA…`). Env names are uppercase (`[A-Z_][A-Z0-9_]*`), same as `webSearch.apiKeyEnv`; a lowercase ref is refused at load. `astro providers health` and `providers test` resolve the same ref and show the origin in the check (`credencial: vault` or `credencial: env` — live labels, kept verbatim until the UI wave), never the value: a missing id is a `down` check citing only the ref, a malformed ref is `down` without echoing the pasted content, and a plain vault becomes a `warn` check (outside the `provider:` aggregate).

Migration: `astro providers vault-import <provider>` (`src/providers/vault-import.ts`) is dry-run by default — it validates that the provider has an env `credentialRef` and that the value exists in the environment without writing anything; `--apply` creates the credential in the vault (`label` = env name) and swaps only the reference in `astro.config.json` (project provider) or `$ASTRO_HOME/config.json` (global profile, #491), through the existing atomic write. If the write fails, the newly created credential is removed (and the previous active one restored). The environment's ephemeral profile, kinds that do not read the vault and already-migrated refs are refused; in `--apply`, `plain` mode outside Windows requires `--allow-plain` (the dry-run already shows the warning). The output shows only refs, never the value (I-03).

## Cost and pricing

| Field | Type | Behavior |
|---|---|---|
| `price` | optional per model | Without a curated price, the ledger records `costUsd: null` and cards/lists show `n/d` — a FREE model (`:free` slug or 0/0 price, ADR-0025) shows `grátis` (#511 — live UI label, kept verbatim) |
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

## Fallback por profile (F-31)

Profiles da model pool aceitam `fallback?: string[]` com nomes de outros profiles. A validação no startup rejeita profile inexistente, autorreferência e ciclo (a mensagem cita o caminho, ex.: `p1 -> p2 -> p1`); `[]` é aceita e equivale a não ter fallback.

O roteador `ProfileFallbackProvider` (`src/providers/profile-fallback-provider.ts`) tenta o profile pedido e percorre `fallback` em ordem declarada (profundidade primeiro, sem repetir profile), reescrevendo `model` para o modelo de cada profile. A política é a existente (F-01/D-14): `auth`/`invalid_request` abortam, `hard_quota` (`provider_quota_exhausted` no Codex) pula e `transient_rate_limit`/`outage` caem para o próximo profile depois dos retries internos. Cada troca audita `profile.failure`/`profile.fallback`; eventos `provider.*` do C6 carregam o `profile` afetado. Pela regra A7/S-13, o destino exige conta livre: o lock do agente migra para a conta do destino (`agent.identity` + `agent.lock.moved`) e um destino ocupado é pulado (`profile.fallback_skipped`) antes do gate, sem entrar na trilha `fallbacks[]`; se nenhum destino estiver livre, o último erro sobe. A credencial do primário nunca acompanha a troca — cada profile usa o próprio `createProvider`. Após um fallback bem-sucedido, o run continua no profile que atendeu (sticky) enquanto o agente detém aquela conta; handoff/novo agente volta ao primário. A cadeia C6 de cada profile segue a mesma regra de conta (`agent.lock.moved`, `provider.fallback_skipped`) e o provider que atendeu também fica sticky pelo run.

O `app` monta o roteador quando a config declara `modelPool`. Providers são criados sob demanda: credencial ausente em um profile não impede o fallback. A cadeia de cada profile é sempre embrulhada pelo C6 (retry da F-01 e `profile` no audit); requisição sem `profile` segue o caminho anterior (model base e C6 só com fallback de provider declarado).

O ledger (F-31d) grava a identidade efetiva que atendeu — `provider`, `model`, `credentialRef`, `quotaDomain` e o preço do modelo de destino — e a trilha aditiva `fallbacks: [{profile, from_provider, to_provider, reason}]`; `profile` continua sendo o profile pedido, não o destino. A quota é checada por entry da cadeia, no domínio de destino e antes da chamada, então `hard_quota` na origem não bloqueia um destino saudável. `credential.acquired` só é emitido quando o provider é criado de fato, com a identidade real; cache hit não adquire credencial. `run.started` traz o `profile` do agent.

`bun src/cli.ts pool health` estende `health` (F6-6): imprime `{status, profiles, providers}` em JSON, com status por profile — `ok` quando o provider primário responde, `degraded` quando ele está fora mas há fallback saudável na cadeia, `down` quando nenhum caminho responde. Sai 0 só com o agregado `ok`.

## Roteamento barato/forte por agente (#58)

`agents.<nome>.modelRouting` declara `cheapModel`/`strongModel` (`provider/id` ativos, no mesmo provider do agente — troca de conta exige aprovação). A compactação (sumarização) chama com `purpose: "cheap"`; a geração usa `strong` por default, e um lado não declarado cai no `model` do agente. O roteador (`src/providers/model-routing.ts`) resolve o provider guardado do modelo de destino — quota, cache e audit ficam no modelo que atendeu — e o ledger grava a identidade efetiva. `profile` e `modelRouting` não combinam: a pool já roteia.

## Call profile por modelo (E1-E8, ADR-0012)

`models[].call` liga a escala uniforme `lvl` 0 (low) … 4 (ultra) ao parâmetro de cada provider, sem hardcode:

```json
{
  "call": {
    "effort": { "param": "reasoning.effort", "map": { "0": "minimal", "1": "low", "2": "medium", "3": "high", "4": "max" } },
    "thinking": { "mode": "toggle", "param": "thinking.type", "on": "enabled", "off": "disabled" },
    "forbidden": ["temperature"]
  }
}
```

| Campo | Comportamento |
|---|---|
| `effort.param` / `effort.map` | `lvl` 0..4 → valor aceito pelo provider; ausente `lvl` usa 2 quando o modelo declara effort (E1); o caminho não pode apontar para raiz de protocolo |
| `thinking.mode` | `always` envia `on`; `adaptive` envia `on` (provider decide); `toggle` usa `on`/`off` conforme a escolha (default `on`); `none` não envia (E2) |
| `forbidden` | caminhos removidos do corpo antes do envio e gravados em `usage["param.stripped"]` como `[{name, reason:"forbidden"}]`; raízes de protocolo (`model`, `messages`, `input`, `stream`, `stream_options`, `tools`, `instructions`) são recusadas na config (E8) |
| `call` na sessão | `RunOptions.call`/`SessionOptions.call` = `{lvl?, thinking?}`; a automação E4/E5 recebe `fixed` em `planEffortChange`/`applyEffortChange`, nunca sobrescrevendo o valor fixado (E3) |
| `effort.auto` / `effort.autoJumpMax` / `effort.maxCumulativeJump` (raiz) | escalada automática (M5, ADR-0024): `auto` default `false` e só se aplica a modelos que declaram `models[].call.effort`; no sinal de não-progresso sobe até `autoJumpMax` (1..2) por decisão e até `maxCumulativeJump` (0..4) acima do baseline, sem passar de `lvl` 4; cada salto permitido e cada negação de cap/teto vira `effort.jump` no ledger, e a negação por segmento já tentado é silenciosa |

`planEffortChange`/`applyEffortChange` (`src/call-profile.ts`) implementam as regras E4/E5 como primitivas: descer e subir 1–2 níveis é automático; subir 3+ exige aprovação. Com `effort.auto`, `planAutoJump` sobe o nível depois que o loop guard (L6, `run.noProgressSegments`) detecta o segmento sem progresso, encolhendo o delta para o teto `lvl 4` e para o budget acumulado; cada salto permitido e cada negação por cap/teto vira `effort.jump` no ledger com `{from,to,delta,baseline,cumulative,allowed,reason,segment}`, sem prompt (I-03), e a negação por segmento já tentado não grava. O lock é por run+agente: o resume relê o último `effort.jump` válido do mesmo run, então caps e baseline não reiniciam; no multi-agent cada agente tem estado próprio e herda só a config. O `usage` grava `lvl`, `effort`, `thinking` e `param.stripped` (E7); em cache hit o `call` não é ecoado, porque nenhuma chamada foi enviada. Texto de raciocínio (`reasoning_content`) nunca é persistido: o parser lê `content`, tool calls e usage, e só quando o model card declara `reasoning` copia `reasoning_content` para um campo runtime-only que vira evento de turno, nunca mensagem, ledger ou audit (I-03, Q-08, #600). The Codex Responses adapter follows the same card gate and reads `response.reasoning_summary_text.delta` / `output_item.done` summaries per item; the final summary, including an empty one, replaces that item's deltas, and distinct items are concatenated in stream order without an added separator (#661).

Providers de plugin não recebem `models[].call`; a factory do plugin deve ler o próprio config se quiser aplicar effort/thinking. A cadeia de fallback usa a entrada `models[]` do provider de destino quando declarada e, sem ela, não herda o `call` do primário (parâmetro de outro protocolo quebraria a chamada). O cache fica acima da cadeia: mudar o `call` de um destino de fallback só invalida a entrada depois do TTL; o escopo por profile cobre o modelo resolvido do profile.

### E6 — valores oficiais reverificados (2026-10-30)

| Provider | Effort | Thinking | Fonte |
|---|---|---|---|
| Anthropic (4.6+) | `output_config.effort`: `low`, `medium`, `high`, `max`; default `high` (Opus/Haiku 5.5: `medium`) | `thinking.type: "adaptive"`; `enabled`+`budget_tokens` é legado e 4.7+ rejeita | `docs.claude.com` (extended thinking / effort) |
| OpenAI (gpt-5.5/gpt-6) | `reasoning.effort`: `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`; gpt-5.5 default `medium` | sem toggle; o raciocínio é do modelo | `platform.openai.com` (reasoning guide) |
| DeepSeek | topo `reasoning_effort` (exemplo oficial: `high`) | `thinking.type: "enabled" \| "disabled"` | `api-docs.deepseek.com` |
| Kimi K3 (`kimi-k3.1-pro`) | topo `reasoning_effort`: `low`, `high`, `max`; default `max` | sempre ligado, sem toggle | `platform.kimi.ai` (chat completions) |
| Kimi K2.6 | — | `thinking.type: "enabled" \| "disabled"` | idem |
| Kimi K2.7-code | — | sempre `enabled`; `disabled` retorna erro | idem |
| NVIDIA NIM (openai-compat) | `reasoning.effort` **quando o modelo expõe**; não verificado para `meta/llama-3.3-70b-instruct` | depende do modelo | `integrate.api.nvidia.com`; omita `call` se o modelo não documentar o parâmetro |
| GLM via NIM | não verificado | não verificado | exige config explícita; nada é hardcoded (E9) |

Mapas sugeridos: Anthropic `{0:"low",1:"low",2:"medium",3:"high",4:"max"}`; OpenAI `{0:"minimal",1:"low",2:"medium",3:"high",4:"max"}`; DeepSeek `{0:"low",1:"low",2:"medium",3:"high",4:"high"}`; Kimi K3 `{0:"low",1:"low",2:"high",3:"high",4:"max"}`. O mapa é config, não constante do harness.

## Contagem de tokens (S-19, D-22)

`src/tokens.ts` conta mensagens e requests sem chamada de rede: tokenizer nativo registrado por provider (`registerTokenizer`) ou estimativa documentada de 4 chars/token. O resultado é `{tokens, source: "measured"|"estimate", tokenizer?}`; texto não vazio nunca conta zero. `countMessageTokens`/`countRequestTokens` incluem conteúdo, tool calls e definições de tools; são determinísticos e não leem ambiente nem segredo (I-03). `sanitize-external` e `handoff/compact` reutilizam `estimateTokens`; o `context-guard` do chat mantém a própria fórmula até S-17. Compaction (S-17) e o retry de overflow consomem essa contagem.

## Judge do objetivo (L4, ADR-0014, #450)

| `run.judge` | Chamadas | Quando |
|---|---|---|
| `off` (default) | nenhuma | — |
| `on` | uma por completion | toda conclusão sem tool calls |
| `auto` | uma por sinal | primeira completion, checkpoint gravado, não-progresso retomado ou `continue` anterior |

Contrato completo (prompt, fail-safe, teto, audit) em `docs/adr/0014-loop-checkpoint-e-nao-progresso.md` (L4).

## Streaming (T3)

Com `CompletionRequest.onToken`, o `openai-compat` pede `stream: true` + `stream_options.include_usage` e consome SSE (`data:`), agregando conteúdo, tool calls fatiadas e usage. Resposta 200 que não é `text/event-stream` cai no parser JSON normal (sem deltas); frames de erro (`data: {"error":...}`) são classificados por `code`/texto como no caminho HTTP (#554: `hard_quota`/`auth`/`invalid_request`/`outage`, nunca `hard_quota` de timeout), e um stream sem nenhum frame vira `ProviderError("outage")`. Depois do primeiro token não há retry nem troca de provider/profile (`streamStarted`), para não duplicar texto; o custo usa o usage do chunk final (sem chunk de usage, usage fica zero).

## SDK de provider (`src/sdk/provider.ts`)

Contratos: `Provider`, `CompletionRequest/Response`, `ToolDef`, `ProviderError` com `ErrorClass` (D-18). Fábrica registrável: `defineProviderFactory(kind, create)`. Harness de teste: `createMockProvider(script)` com `mockResponse`/`mockToolCall`. `Provider.complete(req, signal?)` recebe o `AbortSignal` de cancelamento (F-06): repasse-o ao `fetch` e relance abort sem classificá-lo como erro de provider. No runtime, a troca de provider/profile no fallback e no handoff multi-agent passa por `approveSwap` (F-19); sem ele a troca fica `pending` e o run para em ponto seguro. O multi-agent usa `providerFor(model)` para falar com o provider do modelo do agente (F-31d), não o da entrada.

Exemplo completo: `examples/provider-ollama/ollama.ts` (~90 linhas).

## SDK de tool (`src/sdk/tool.ts`)

Contratos: `Tool`, `ToolManifest`, `ToolContext`, `ToolResult`, `ToolError`. `validateManifest` (I-12) falha cedo no load do plugin via `defineTool`. Harness: `createMockTool`. Erros voltam como resultado (`toolFailure`/`toolSuccess`), não como exceção.

Exemplo completo: `examples/tool-sql/sql.ts` (~70 linhas).

## Criando um provider

| Passo | O quê |
|---|---|
| 1 | Implementar `Provider.complete(req)` devolvendo `CompletionResponse` |
| 2 | Classificar falhas com `ProviderError` (`transient_rate_limit`, `hard_quota`, `auth`, `outage`, `network_timeout`, `invalid_request`) |
| 3 | Ler segredo de `env[credentialRef]` ou de `vault:<credentialId>` (I-03) — nunca da config em claro |
| 4 | Envolver com `defineProviderFactory("meu-kind", create)` e exportar em plugin `definePlugin({ name, providers: [factory] })` |
| 5 | Testar com `createMockProvider` e um servidor mock — sem rede real |

## Confiança de plugin (I-13)

| Entrada em `plugins` | Carrega? |
|---|---|
| Caminho local (`./x.ts`, absoluto) dentro do cwd do run | Só com o cwd confiável/aprovado no trust (#255). Pasta não confiável e sem TTY: warn e segue sem o plugin — importar executaria código do projeto antes da aprovação |
| Pacote remoto (`meu-plugin`, `@org/plugin`) | Só se listado em `ASTRO_PLUGIN_ALLOWLIST` do env do run (separado por vírgula); fora dela, warn e segue sem o plugin |

Caminho relativo resolve a partir do cwd do run, não do diretório do processo. Caminho local fora do cwd (inclusive via symlink) é ignorado: o trust da pasta não cobre código externo. `file:` URL é tratada como pacote remoto: exige `ASTRO_PLUGIN_ALLOWLIST` do env e NÃO passa pelo confinamento do cwd; prefira caminho local para herdar o trust da pasta.

O loader valida o manifesto completo da tool (I-12); tool de plugin sem os campos obrigatórios é ignorada no load com warn. O dispatch revalida e nega com `invalid_manifest` (#264).

`astro config push` não publica config com `plugins` sem `--allow-plugins`, e `pull` remove os plugins da config puxada sem a mesma flag (a config gravada registra `provenance.registry`). O env é o único trust anchor que uma config puxada não consegue alterar.

## Smoke manual por provider

Os testes automatizados nunca chamam providers reais. Para validar credenciais de verdade, uma vez por provider:

| Provider | Preparação | Comando | `agent.model` |
|---|---|---|---|
| NVIDIA NIM | exportar `NVIDIA_API_KEY` | `bun src/cli.ts run "diga oi"` | `nvidia/meta/llama-3.3-70b-instruct` |
| OpenRouter | exportar `OPENROUTER_API_KEY` | idem | `openrouter/openai/gpt-4o-mini` |
| Codex OAuth | sessão autenticada em `~/.codex/auth.json` | idem (sem exportar chave) | `codex/gpt-5.5` |

Variável ausente: falha antes de qualquer chamada, com erro tipado `credential_missing` (#510) — `erro: credential_missing: defina <NOME_DA_VARIAVEL> no ambiente (provider "<id>") · exporte a variável no shell ou salve a credencial no cofre (astro providers vault-import; /provider na TUI)`. A mensagem cita o nome, nunca o valor. Id de vault ausente segue a mesma regra: a mensagem cita só `vault:<credentialId>` e o próximo passo é salvar no cofre.

Na TUI, a credencial do provider/modelo ativo que não resolve é detectada localmente antes do primeiro prompt (#616), sem chamada de rede: o boot nomeia só o ref e abre o passo de credencial do provider salvo, mantendo provider e modelo. A chave colada vai para o cofre e só `credentialRef` muda na camada que declarou o provider (projeto ou `$ASTRO_HOME/config.json`); um nome de variável de ambiente continua aceito e seu valor nunca é gravado. Cancelar, ou gravar uma referência que ainda não resolve, sai com a mensagem acionável e sem trocar de identidade (I-08); `--provider`/`ASTRO_PROVIDER` seguem a precedência documentada e comando não interativo não pergunta nem grava.
