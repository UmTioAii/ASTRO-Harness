# Doctor

Local diagnosis of ASTRO: versions, dependencies, config, credentials by name and disk; `--online` adds provider health (F6-6) and the connection of each MCP server (C2).

| Covers | Does not cover |
|---|---|
| `astro doctor [--json] [--fix] [--online]`, checks and JSON format | Fixing config, credentials or network on its own |

## Command

| Flag | Effect |
|---|---|
| none | Offline, deterministic checks, no network. |
| `--json` | Emits only the JSON payload (the one-line-per-check output is left out). |
| `--fix` | Creates `$ASTRO_HOME` when absent (0700); it never creates the artifact root and refuses a relative path, with `..`, a symlink or one that is a file. |
| `--online` | Runs `runHealthCheck` (F6-6): one check per provider, the vault (`vault`), an `online` aggregate and a connection probe per enabled MCP server. Without the flag no connection happens. |

## Checks

| Check (display) | `name` |
|---|---|
| `bun`, `node` | `bun`, `node` |
| `dependencies`, `dist` | `dependencies`, `dist` |
| `config`, `global config` | `config`, `configGlobal` |
| `model` (only with an override) | `model` |
| `credential <id>` | `credential:<id>` |
| `mcp`, `skills` | `mcp`, `skills` |
| `mcp <nome>` (only `--online`) | `mcp:<nome>` |
| `astro home`, `attachments`, `disk` | `astroHome`, `attachments`, `disk` |
| `provider references` | `provider.references` |

A secret never enters the output: `name`, label and detail go through `redactSecrets` (I-03). `name` is a stable slug; `label` is display only.

For `codex-oauth`, `credential <id>` reports where the grant lives - the ASTRO vault or the read-only fallback file - and warns when the vault grant and the fallback file hold different accounts (ADR-0043 CR-7). It also tells the three failure states apart: ambiguous (more than one active grant), unusable (a grant or a fallback file that does not parse) and unreadable (a vault that cannot be opened); the messages name the path actually at fault (the vault or the fallback file) and never an account id or a token.

The `model` check only appears when the active model has a provider override (#625): it shows the effective value next to the catalog value (`context 64000 (catalog 400000)`). A malformed override becomes `fail` naming the field and the offer does not enter the catalog; without an override the output is the same as before.

### `provider.references` (PL-6, #668)

Offline check over the known project/global/store sources (`readReferenceSources` + pure `inventoryReferences` from `src/providers/references.ts`); it never runs a removal preflight and never reads vault or environment values — only the known config/store files, and only safe descriptors.

| Situation | `level` | `status` (public) | exit code |
|---|---|---|---|
| no stale references | `ok` | `ok` | unchanged |
| only inert stale refs (shadowed, unselected) | `warn` | `warn` | unchanged (`0` unless another check fails) |
| any executable stale ref | `fail` | `error` (alias `level: "fail"`) | `1` |

The detail names each safe stale reference with its layer source and pointer (`model "p/ghost" at <config path>#/agent/model: missing`). Values that are opaque (32+ hex), control-character or secret-shaped are suppressed: the detail shows `value suppressed` (live string, kept verbatim) and the raw value never reaches text output or the `doctor/v1` JSON (I-03). Ordinary safe provider/model IDs stay readable. A malformed or unavailable layer keeps its existing error (`config`/`configGlobal`) and is never treated as empty: stale refs from the remaining parseable layers are still reported. The completed check passes through `sanitizeCheck` like every other check.

## Effective config and isolation

The offline `config` check validates the project layer and the effective config (global + project). A project layer can only narrow the global policy (ADR-0029, I-01). If the merge is refused, `config` becomes `fail` with the redacted reason and the `attachments` check does not present TTL or ceiling as effective values; the absence of config uses the documented defaults.

Absence is determined by the layers, not by provider resolution: `NoProviderError` does not count as absent config. When there is no provider, the doctor injects a synthetic diagnostic provider, without persistence or network, to validate the full effective config with the runtime schema. Thus a present but invalid global layer (for example, `permissions.mode`, `attachments.artifactTtlDays` or an unknown tool of a named agent) fails with exit 1 instead of becoming `TTL 7d`/`1.0 GiB` (#523). The schema refuses an unknown tool in a named agent; the main agent's nominal allowlist depends on the registry and stays validated at runtime.

The collection accepts `projectCwd`, `configPath`, `projectSkillsRoot` and `userSkillsRoot` so tests can isolate the project and the skills. In the CLI, the defaults remain the process cwd, `<cwd>/astro.config.json` and the runtime skill roots (`$ASTRO_HOME/projects/<chave>/skills` and `$ASTRO_HOME/skills`, #468). A relative `configPath` and `projectSkillsRoot` resolve against `projectCwd`; `userSkillsRoot` resolves against the process cwd (the same base as the skill loader).

## `--online`

Health uses the same path as `astro health`: `GET {baseUrl}/models` with the environment credential, `redirect: "error"` and a 5s timeout per provider. Each `HealthCheck` becomes a check, plus the aggregate:

| Health | Doctor | Level |
|---|---|---|
| `provider:<id>` `ok` | `provider:<id>` | `ok`, with latency |
| `provider:<id>` `down` | `provider:<id>` | `error` (`fail` in the alias) |
| `vault` | `vault` (label `vault`) | `ok`; metadata only |
| aggregate | `online` | `ok` or `error` |

Health's `degraded`/`down` only exist with a provider down, and both become `error`: the `online` aggregate is never `warn` and `degraded` (e.g. a missing credential) exits with 1.

`--online` uses `loadEffectiveConfig`: the global layer (`$ASTRO_HOME/config.json`) and the environment profile count. If no provider remains, `online` becomes `ok` without network; an invalid project config becomes `warn`; an unexpected failure becomes `online` `error`, never an exception.

## `--online`: MCP (C2)

Each **enabled** MCP server of the effective config becomes a `mcp:<nome>` check (label `mcp <nome>`), using the same `MCPClient.connect` as the runtime: only the `initialize` handshake runs (no `tools/list`). The budget is 5s per server — or the server's own `timeoutMs`, when smaller — and it is applied **at the transport** (`min(server.timeoutMs, 5s)`), not only in the outer race: without that a stuck server would hold the process for the config's 30s. `timeoutMs` is a knob only for `--online` (provider health and MCP probe); both use 5s by default, so a second parameter would have no use. The probes run in parallel; when done, the client is closed.

| Situation | Level | Reason |
|---|---|---|
| `initialize` handshake ok | `ok` | client closed right after, even if `close()` throws |
| refusal, process error or timeout | `error` | reason in the message, never an exception; a late client is closed |
| `enabled: false` | no check | no connection is made and nothing is reported |
| absent, invalid config or no active provider | no check | no validated server list; `online` already reports the reason |
| unexpected failure of the probe itself | `mcp:probe` `error` | its own slug, so it does not collide with the offline `mcp` aggregate |

A transport outside `stdio`/`sse`/`http` does not pass `validateMcpServers`; the probe repeats the check as defense in depth and fails closed with `error`. The message never echoes a credential: the server's values (the `env:NOME` header already resolved and each `env` value) are swapped for `[REDACTED]` **before** `redactSecrets`, and any URL becomes `[url]` — a hostile server that returns `Authorization: <token>` does not leak into `--json` or into a log (I-03). The connector is injectable (`mcpConnect`) so a test opens no socket.

## `--json` payload

```json
{
  "schema": "doctor/v1",
  "checks": [{ "name": "bun", "status": "error", "message": "1.3.9 below the minimum >=1.4.0", "level": "fail", "label": "bun" }],
  "summary": { "ok": 0, "warn": 0, "fail": 1 }
}
```

| Field | Contract |
|---|---|
| `name` | stable slug: `bun`, `node`, `dependencies`, `dist`, `config`, `configGlobal`, `astroHome`, `attachments`, `skills`, `disk`, `mcp`, `mcp:<nome>`, `mcp:probe`, `credential:<id>`, `provider:<id>`, `provider.references`, `vault`, `online` |
| `status` | `ok`, `warn` or `error` (#61) |
| `message` | readable detail; empty without detail |
| `label` | display; it may change without breaking scripts |
| `level`, `detail` | aliases of `status`, `message`; `error` appears as `fail` |
| `summary` | count by `level`: `ok`, `warn`, `fail` |
| `fixes` | only with `--fix`; `applied`/`errors` redacted |

Exit code: `0` without `fail`; `1` with some failed check (including a provider down or an unreachable MCP server) or a `--fix` error.

References: I-03, #61, C2, F6-6.
