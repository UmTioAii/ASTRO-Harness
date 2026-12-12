# Providers runtime: call profile, SDKs and smoke

Goal: what the runtime does per call with a provider — effort/thinking call profile, token counting, judge, streaming — plus the provider/tool SDKs, plugin trust, creating a provider and the manual smoke.

| Covers | Does not cover |
|---|---|
| `models[].call` profiles, token counting, judge, streaming, provider/tool SDK, creating a provider, plugin trust, manual smoke | Provider identity, credentials, vault, catalog seeds, fallback and per-agent routing (`docs/providers.md`); model cards (`docs/provider-cards.md`) |

## Call profile per model (E1-E8, ADR-0012)

`models[].call` binds the uniform numeric `lvl` scale 0 (lowest) … 4 (highest) to each provider's parameter, without hardcoding. The resolution happens once, where `ModelEntry` is built: user configuration wins, the provider card supplies the default, and the allowed levels are derived from the model's `efforts`, so a selection the backend would reject is clamped. `callFor` and the request body read that same resolved profile. The number is the contract; the display label and wire value are provider-specific (ADR-0024), for example Codex maps 0..4 to `low`/`medium`/`high`/`xhigh`/`max` and excludes `ultra` — it is Codex subagent delegation, not an API effort value (#754):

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
| Codex OAuth | ASTRO login stores the grant in the local vault (ADR-0043); `~/.codex/auth.json` is a read-only fallback | same (no key export) | `codex/gpt-6.2-astra` |

Missing variable: fails before any call, with typed error `credential_missing` (#510) - `error: credential_missing: set <VARIABLE_NAME> in the environment (provider "<id>") · export the variable in the shell or save the credential in the vault (astro providers vault-import; /provider in the TUI)` (live error message). The message cites the name, never the value. A missing vault id follows the same rule: the message cites only `vault:<credentialId>` and the next step is saving to the vault.

In the TUI, an active provider/model credential that does not resolve is detected locally before the first prompt (#616), with no network call: boot names only the ref and opens the saved provider's credential step, keeping provider and model. The pasted key goes to the vault and only `credentialRef` changes in the layer that declared the provider (project or `$ASTRO_HOME/config.json`); an env var name remains accepted and its value is never stored. Cancelling, or saving a reference that still does not resolve, exits with an actionable message and without switching identity (I-08); `--provider`/`ASTRO_PROVIDER` follow the documented precedence and non-interactive commands neither ask nor write.

