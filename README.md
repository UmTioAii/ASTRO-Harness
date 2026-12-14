<p align="center">
  <img src="docs/assets/banner-hero.png" alt="ASTRO: multi-agent coding harness. Orchestration, tooling, control." width="900">
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@umtioai/astro-harness"><img src="https://img.shields.io/npm/v/@umtioai/astro-harness" alt="npm"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License: MIT"></a>
  <a href="https://github.com/UmTioAii/ASTRO-Harness/actions/workflows/ci.yml"><img src="https://github.com/UmTioAii/ASTRO-Harness/actions/workflows/ci.yml/badge.svg" alt="CI status"></a>
</p>

<h1 align="center">ASTRO — a local, terminal-first harness for AI coding agents</h1>

ASTRO runs AI coding agents on your machine under governance you can prove. It is built around one question: **after the agent acts, can you say what it did, what it cost, and who allowed it?**

Every request becomes a session that plans, reads, writes, and runs code inside a declared scope. Model calls are metered in an append-only ledger. Tool calls pass an allowlist, a permission gate, and path confinement. Every decision lands in a sanitized audit log. It runs on your machine, against the providers you choose — OpenAI-compatible endpoints, Codex OAuth, NVIDIA NIM, OpenRouter, or a zero-config provider from environment variables — with no hosted service, no account, and no telemetry by default.

> **Status: alpha.** Interfaces can still change.

## Status and roadmap

- **Shipped — alpha.6 (2026-12-14).** Milestone [#4](https://github.com/UmTioAii/ASTRO-Harness/milestone/4) closed with 40/40 issues: TUI overhaul (committed-entry pager, full-screen views capped to the viewport, grouped `/help`, timeline spans with a turn divider, footer provider segment), Codex OAuth grants in the local vault with CLI login/logout and `/usage` usage limits, complete provider preset cards (OpenRouter, Codex, NVIDIA) with in-session model discovery, and the audit residuals closed. Released as `v0.1.0-alpha.6` (`npm install -g @umtioai/astro-harness@alpha`). Roadmap record: [`docs/alpha.6-roadmap.md`](docs/alpha.6-roadmap.md).
- **Next — alpha.7.** [Milestone #5](https://github.com/UmTioAii/ASTRO-Harness/milestone/5), open issues #1017–#1027: profiles (`mode`), cost control and presets for the alpha.7 cost model, billing v4 scopes (ADR-0023), ledger schema 4 with `session_id`, and the `/config` surface for the billing fields.

## Contents

- [Status and roadmap](#status-and-roadmap)
- [Why ASTRO?](#why-astro)
- [Quick start](#quick-start)
- [Feature highlights](#feature-highlights)
- [Install and first run](#install-and-first-run)
- [Concepts in one minute](#concepts-in-one-minute)
- [CLI commands](#cli-commands)
- [Inside the session (TUI and `astro chat`)](#inside-the-session-tui-and-astro-chat)
- [Configuration](#configuration)
- [Approvals and permission modes](#approvals-and-permission-modes)
- [Tools](#tools)
- [Agents, subagents, and handoffs](#agents-subagents-and-handoffs)
- [Skills](#skills)
- [MCP](#mcp)
- [Web tools](#web-tools)
- [Sessions and state](#sessions-and-state)
- [How a run works](#how-a-run-works)
- [Observability](#observability)
- [Security](#security)
- [Troubleshooting](#troubleshooting)
- [Current limitations](#current-limitations)
- [Development](#development)
- [Documentation](#documentation)
- [Contributing](#contributing)
- [License](#license)

## Why ASTRO?

Most coding agents stop at "the model can edit files." ASTRO adds the governance layer that matters once the agent works unattended:

- **Cost you can see and cap.** Every model call appends agent, provider, model, tokens, and cost to `.astro/ledger.jsonl`. Budgets warn, ask, and hard-cut before the invoice surprises you.
- **Approvals that leave a trail.** Tools run only from the agent allowlist, behind a permission gate and path confinement. Every decision — including shell commands, logged by hash — lands in an append-only, sanitized audit log.
- **Scope by declaration, not inheritance.** Agents carry their own model, tools, and budget. A subagent's scope is always a subset of its parent's, and it never spawns grandchildren.
- **Runs you can replay.** `replay`, `resume`, and `continue` recover or re-verify any run from the ledger and checkpoints. The prompt itself is never stored — only its hash.
- **Local by default.** No account, no hosted service, no telemetry. Secrets live in the local vault and never reach logs, ledger, errors, or prompts.

Details: [budget, quota and loop guards](#budget-quota-and-loop-guards) · [permission modes](#approvals-and-permission-modes) · [security guarantees](#security).

## Quick start

Requires Node.js 18 or newer; the pinned Bun runtime ships with the package, so no separate Bun install is needed.

```bash
npm install -g @umtioai/astro-harness@alpha
astro
```

The first `astro` opens the setup wizard (see [Install and first run](#install-and-first-run)). After setup, run one task and exit:

```bash
astro run "explain the retry path in src/api.ts"
```

## Feature highlights

| Area | What you get |
|---|---|
| **Governance** | Per-agent scope, cost, and quota per account. Explicit approvals and a sanitized, append-only audit trail. |
| **Spend control** | Tokens and cost per call in `.astro/ledger.jsonl`. A budget with warning, ask, and hard ceiling. Token quotas enforced in the Control preset. |
| **Reproducibility** | `replay`, `resume`, and `continue` from the ledger and checkpoints. Durable, digest-checked handoffs between agents. |
| **Multi-provider** | OpenAI-compatible providers, Codex OAuth, a declared model pool with deterministic routing, or a zero-config provider from environment variables. |
| **Multi-agent** | Declared agents, runtime subagents bounded by the parent scope, per-account concurrency, and parent-mediated handoffs. |
| **Extensibility** | Skills (`/<name>`), MCP servers (`mcp__<server>__<tool>`), web search and fetch with citations, file attachments, and persistent memory. |
| **Small surface** | No runtime dependencies in the harness code. The package ships a pinned Bun runtime. Ink and React load only for the TUI. |

<p align="center">
  <img src="docs/assets/banner-install.png" alt="" width="900">
</p>

## Install and first run

**Requirements:** Node.js 18 or newer. The pinned Bun runtime ships with the package, so a global Bun install is not required.

**Platforms:** Windows, macOS, and Linux.

```bash
npm install -g @umtioai/astro-harness@alpha
astro
```

The first time you run `astro` in a terminal, the setup wizard starts automatically. It asks these questions, in order:

1. **Terms.** Five lines, accepted once per version with an empty answer. The acceptance is stored in `$ASTRO_HOME/state.json`. Any other answer, including EOF, declines and exits without writing.
2. **Shell-risk consent.** Three lines about running commands on your machine. `Enter` accepts and records the consent. **Any other answer, `y` included, declines**, and the shell (`run_command`) stays off for that session.
3. **Setup.** The wizard asks for the preset (`default` or `control`) and walks the provider screen. The key goes to the local vault at `~/.astro/vault.json` (DPAPI on Windows, file mode `0600` elsewhere). The configuration stores only `vault:<credentialId>`. **The key never reaches the project, the ledger, or the audit log.**

The wizard asks once per layer (global and project) and never overwrites an existing configuration file. Without a terminal, it asks nothing and writes nothing.

To run the setup again later, use:

```bash
astro setup --yes
```

`astro setup --yes` creates the missing configuration layer and accepts the defaults. Use it only when you want to run setup again.

Useful entry points:
- `astro --help` prints the full command reference.
- `astro --version` prints the version.
- `astro chat` starts the line-based session, for terminals that cannot host the full-screen TUI.
- `ASTRO_BUN_PATH` selects another Bun binary. This is required with `--omit=optional` or `--ignore-scripts`.

**Windows (PowerShell):**

```powershell
$env:ASTRO_BUN_PATH = "C:\path\to\bun.exe"
astro
```

**Linux and macOS (Bash, Zsh):**

```bash
export ASTRO_BUN_PATH=/path/to/bun
astro
```

### Start a provider without the wizard

A complete environment set (key plus model) becomes an ephemeral provider. It is used only by that invocation and is never written to disk.

**Windows (PowerShell):**

```powershell
$env:NVIDIA_API_KEY = "your-key-here"
$env:NVIDIA_MODEL = "meta/llama-3.3-70b-instruct"
$env:NVIDIA_BASE_URL = "https://integrate.api.nvidia.com/v1"   # optional, this is the default
astro
```

**Windows (cmd):**

```bat
set NVIDIA_API_KEY=your-key-here
set NVIDIA_MODEL=meta/llama-3.3-70b-instruct
set NVIDIA_BASE_URL=https://integrate.api.nvidia.com/v1
astro
```

**Linux and macOS (Bash, Zsh):**

```bash
export NVIDIA_API_KEY="your-key-here"
export NVIDIA_MODEL="meta/llama-3.3-70b-instruct"
export NVIDIA_BASE_URL="https://integrate.api.nvidia.com/v1"   # optional, this is the default
astro
```

Variables set with `$env:` or `set` last only for the current window. To persist them on Windows, use `setx NAME "value"` and open a new window.

`OPENAI_*`, `NVIDIA_*`, and `OPENROUTER_*` are the supported sets. `ASTRO_PROVIDER` selects one by name. Without it, exactly one complete set is used, and two or more is a typed ambiguity error. A partial set never selects anything. An `http://` base URL requires `ASTRO_ALLOW_INSECURE_BASE_URL=1` (development only).

| Provider kind | Credential |
|---|---|
| `openai-compat` | `credentialRef` naming an environment variable or `vault:<id>`. Optional for local servers such as Ollama and LM Studio. |
| `codex-oauth` | `~/.codex/auth.json`, or the `credentialsPath` you declare. |

### Uninstall

```bash
npm uninstall -g @umtioai/astro-harness
```

Removing the package does not remove your local data. To delete the vault, sessions, and global configuration as well, remove `$ASTRO_HOME` (default `~/.astro`).

**Windows (PowerShell):** `Remove-Item -Recurse -Force $HOME\.astro`

**Linux and macOS:** `rm -rf ~/.astro`

Deleting `$ASTRO_HOME` also deletes stored credentials. Each project's `.astro/` folder is separate and is not removed by this command.

## Concepts in one minute

| Concept | Meaning |
|---|---|
| **Run** | One `astro run` or one session task, end to end. Identified by a `run-id`, recorded in the ledger and audit log. |
| **Turn** | One user request through the final answer. This is the policy unit: visible in Control and bounded by `run.maxTurns`. |
| **Round** | One provider call plus the tools it requests. A loop valve, bounded by `run.maxRoundsPerTurn`, that fires only when a turn does not converge. |
| **Agent vs. subagent** | An agent is a declarative role (model, tools, prompt). A subagent is one execution spawned at runtime. Its scope is always a subset of the parent's, and it never spawns grandchildren. |
| **Preset vs. profile** | A preset is the shape of the configuration (`default` or `control`). A profile is a model-pool entry that picks the model. Rule: **the preset chooses the config format, the profile chooses the model.** |

## CLI commands

All commands run as `astro <command>`. From a clone, `bun src/cli.ts <command>` is equivalent.

<details>
<summary><strong>Full command reference</strong></summary>

| Command | What it does |
|---|---|
| `astro` | Opens the TUI. Without a TTY, prints the command reference. |
| `astro run "<prompt>"` | Runs a task end to end. Prints the answer and a summary (model, tokens, cost, ledger and audit paths). |
| `astro chat` | Line-based interactive session. Works with piped stdin. |
| `astro setup [--yes]` | Creates the missing configuration layer. Runs automatically on the first `astro`. `--yes` accepts the defaults. |
| `astro replay <run-id> --task "<prompt>"` | Re-runs a task and compares it with the original record. Exits with 1 on divergence. |
| `astro resume <run-id> --task "<prompt>"` | Resumes an interrupted run from its recorded agent. |
| `astro continue <run-id> [--task ...]` | Starts a new run from a saved checkpoint, optionally with another agent. |
| `astro health` | Validates config, credentials, and provider connectivity (`GET /models`). Reports `ok`, `degraded`, or `down`. |
| `astro doctor [--json] [--fix] [--online]` | Local diagnostics: versions, dependencies, build, config, credential names, skills, MCP, permissions. See [`docs/doctor.md`](docs/doctor.md). |
| `astro providers <health\|list\|test\|vault-import\|logout>` | Inspects providers, tests credentials, imports secrets into the vault, logs out of the Codex grant. |
| `astro pool <list\|health>` | Inspects the model pool and per-profile health. |
| `astro agents list` / `astro models list [--seeds] [--json]` | Lists declared agents and the model catalog. |
| `astro locks [release <run>]` | Inspects and releases per-account run locks. |
| `astro cost --by-agent` | Cost per agent and profile, read from the ledger. |
| `astro handoff show <handoff_id>` | Inspects a durable handoff and its compaction audit. |
| `astro config <push\|pull> <org/project>` | Shares configuration through a registry (`ASTRO_CONFIG_REGISTRY`, `GH_TOKEN`). |
| `astro config migrate [--apply]` | Upgrades the configuration document to the current schema. |
| `astro skills <list\|show\|validate\|install\|remove\|verify>` | Manages skills. See [Skills](#skills). |
| `astro mcp <list\|test <server> <tool>>` | Inspects and probes MCP servers. See [MCP](#mcp). |
| `astro serve [--port <n>]` | Exposes `/metrics` in Prometheus format (default port **9090**). |
| `astro eval` / `astro bench` | Regression gate over the golden dataset (mock mode) / latency, tokens-per-second, and cost per model. |
| `--help`, `help`, `--version` | Command reference and version. |

Common flags: `--config <path>`, `--cwd <dir>`, `--provider <name>`, `--permission-mode <ask|allow-edits|bypass>`, `--no-global-config`, `--allow-critical <path>`, and `--allow-sensitive <glob>` (the last two require `--i-understand`, and only work in run, chat, and TUI). Run `astro --help` for the full list.

</details>

## Inside the session (TUI and `astro chat`)

Both interfaces share the same slash commands. `/help` lists them live.

<details>
<summary><strong>Full slash command reference</strong></summary>

| Command | Action |
|---|---|
| `/model [target]` | Lists models or switches. In the TUI, opens the picker. |
| `/mode [mode]` | Lists or switches the permission mode. `bypass` requires `/mode bypass confirm`. |
| `/shell [shell]` | Lists host shells. `/shell <shell> confirm` persists `shell.default`. |
| `/config [key value]` | Shows the config summary. With a key and value, edits and persists the change. In the TUI, bare `/config` opens the config screen. |
| `/providers`, `/provider <list\|add\|edit\|remove\|use>` | Provider screens and profile management. |
| `/session`, `/details` | Session id, model, turns, tokens, cost, and file. |
| `/usage` | Session usage plus budget and quota status. |
| `/sessions`, `/resume <n\|id>`, `/save`, `/export [file]` | Persisted sessions: list, resume, save, export to Markdown. |
| `/compact [force]`, `/memory [path]`, `/log [n]`, `/terms` | Compaction, injected memory, the in-memory log screen, and terms of use. |
| `/theme [dark\|light\|contrast]`, `/timeline [minimal\|standard\|full]` | Theme and timeline verbosity, saved per project. |
| `/attach <path> [start:end]`, `/paste`, `/detach [n\|all]` | Attachments: file, clipboard, detach. |
| `/init`, `/clear` (`/new`), `/exit` (`/quit`, `/q`) | Creates `AGENTS.md`, clears context, quits. |

</details>

**Keybindings in the TUI:**
- `enter` sends the message. During a turn, it queues the message.
- `shift+enter` adds a newline.
- `tab` completes a command or `@file`. During an approval, it opens the diff when the call carries a patch.
- `ctrl+o` expands tool output.
- `ctrl+t` reveals reasoning.
- `ctrl+c` or `ctrl+d` cancels the turn, then exits.
- `ctrl+x` is the leader key: `c` clear, `n` new conversation, `m` models, `l` sessions, `t` theme, `e` or `q` exit.

Full layout: [`docs/tui-layout.md`](docs/tui-layout.md).

## Configuration

ASTRO reads `astro.config.json` from the directory where you run it. A global layer at `$ASTRO_HOME/config.json` may also exist. Project values win, `--no-global-config` ignores the global layer, and flags such as `--permission-mode` win over both. The schema target is `2.2.0`. `astro config migrate` is the only command that migrates the document.

```json
{
  "version": "2.2.0",
  "preset": "default",
  "providers": {
    "nvidia": {
      "kind": "openai-compat",
      "baseUrl": "https://integrate.api.nvidia.com/v1",
      "credentialRef": "NVIDIA_API_KEY"
    }
  },
  "models": [
    { "provider": "nvidia", "id": "meta/llama-3.3-70b-instruct", "tags": ["writing-code", "tools"], "context": 131072 }
  ],
  "agent": { "model": "nvidia/meta/llama-3.3-70b-instruct" }
}
```

Everything else has a safe default:

| Field | Default | Meaning |
|---|---|---|
| `preset` | `default` | `default` hides counters and advanced knobs. `control` exposes them. `simple` normalizes to `default`. |
| `run.maxTurns` | `500` | Turns per run. Choose `250`, `500`, `1000`, or `unlimited` via `/config`. |
| `run.maxRoundsPerTurn` | `500` | Rounds inside a turn. Choose `100`, `200`, `500`, or `unlimited` via `/config`. |
| `agent.maxSteps` | round alias | Readable alias kept from schema 1. An explicit `run.maxRoundsPerTurn` wins. |
| `agent.tools` | `read_file`, `write_file`, `edit`, `grep`, `list_dir`, `run_command`, `question` | The allowlist. Omitting it does **not** widen access. `agents.<name>.tools` inherits the main agent's list. |
| `paths.ledger` / `paths.audit` | `.astro/ledger.jsonl` / `.astro/audit.jsonl` | Where the append-only records live, relative to the working directory. |
| `permissions.mode` | `ask` | Whether a tool call asks, is allowed, or is denied before it runs. |
| `shell.mode` | `host` | `host` runs shell commands on the host with per-command approval. `off` disables the tool. |

**Turns and rounds answer different questions.** A turn is a policy and appears in Control. A round is a loop valve. `unlimited` removes only that ceiling, never the budget, approval, or security controls. A schema 1.x file that declares `run.maxTurns` does not load. The error asks you to confirm the new meaning and set the version explicitly (`config_migration_required`).

A full example with three providers is in [`astro.config.example.json`](astro.config.example.json). The provider guide is in [`docs/providers.md`](docs/providers.md).

### Editing live with `/config`

Inside a session, `/config <key> <value>` validates and atomically persists the change, using the same rules as editing the file by hand. Editable keys: `preset`, `run.maxTurns`, `run.maxRoundsPerTurn`, `budget.scope`, `budget.limitUsd`, `budget.warnAt`, `budget.onExceed`, `budget.hardCeilingUsd`, `team.projectBudgetUsd`, `team.sessionBudgetUsd`, `team.weekBudgetUsd`, `permissions.mode`, `shell.default`, `tui.verbosity`, and `tui.streamThrottleMs`.

In the `default` preset, `run.maxRoundsPerTurn`, `team.sessionBudgetUsd`, and `team.weekBudgetUsd` are read-only. Switch to `control` to edit them.

### Presets: `default` vs. `control`

| | `default` | `control` |
|---|---|---|
| Turn and round counters, budget and quota detail in the UI | Hidden | Visible |
| `run.maxRoundsPerTurn`, `team.sessionBudgetUsd`, `team.weekBudgetUsd` via `/config` | Read-only | Editable |
| Enforcement of `quota` and `team.agentQuotas` | Validated and warned on load, not enforced | **Enforced**, blocks before spending |

Both presets enforce the same security floor. Only visibility and quota enforcement differ.

### Budget, quota, and loop guards

```json
{
  "budget": { "scope": "day", "limitUsd": 5, "warnAt": 0.8, "onExceed": "ask", "hardCeilingUsd": 10 },
  "quota": { "default": { "dailyTokens": 2000000, "monthlyCostUsd": 20 } },
  "run": { "checkpointAt": 0.8, "noProgressSegments": 3, "judge": "off" }
}
```

- `budget.scope` is `day`, `month`, `project`, or `use-as-you-go`. `limitUsd: null` records cost without blocking. `onExceed` is `ask` or `stop`. `hardCeilingUsd` is a physical cut.
- **When the budget runs out:** at `warnAt`, the footer and `/usage` show `⚠ aviso`. At the limit with `onExceed: "ask"`, the run pauses and asks `[c]ontinue · [l]ower effort · [a]ise limit · [p]stop`. Raising the limit requires a value above current spend and above the old limit. Going above the hard ceiling requires typing `CONFIRMAR` and a new, higher ceiling. EOF or an unrecognized answer stops the run at a safe point. In non-interactive mode, `ask` records the pending budget decision and stops safely.
- `quota` is validated in both presets and enforced only in Control.
- `run` holds the loop guards. `checkpointAt` writes a checkpoint once at that fraction of the limit. `noProgressSegments` pauses when consecutive segments change nothing. `judge` is `off`, `on`, or `auto`.

Tool output is bounded. `outputLimit` defaults to `{ "maxTokens": 8000, "shareOfWindow": 0.05 }`, so a result is capped at the smaller of `maxTokens` and `shareOfWindow × context`. Oversized output goes to `.astro/outputs/<run>/`, and the model receives the head, the tail, and a source reference. Sessions compact before the context window fills. They keep the recent tail and turn older history into a redacted `CompactionArtifactV1`.

## Approvals and permission modes

| Mode | Behavior |
|---|---|
| `ask` (default) | Common reads are allowed. Critical reads, edits, critical writes, deletes, and shell calls ask. |
| `allow-edits` | Edits run without asking. Critical reads, critical writes, deletes, and shell calls still ask. |
| `bypass` | Everything runs without asking, except the immutable file hard block. On the host shell, even a blocked command is allowed, behind a visible risk banner. Entering requires `/mode bypass confirm`, is audited, and stays visible. Switching provider or credential still asks in every mode. |

File-tool prompts offer four answers: `s` once, `a` always (session grant), `r` reject (revokes pending grants), and `n` deny. Shell prompts offer `[a] allow once`, `[d] deny once`, and `[p] always (project)`. `p` saves a command-prefix rule in `shell.approvals`, and the prompt names the exact pattern before you answer. Blocked commands show `blocked: <code>`. **Anything else denies.** An empty answer, EOF, or an unrecognized key is a denial, never an approval. A saved `always` approval is checked per part before `shell.rules` and can lift a covered `deny`.

A fixed floor is enforced in **every** mode, including `bypass`:
- `.astro/` and configured `protectedPaths` cannot be written.
- Critical paths (`.env*`, secrets, tokens, keys, the vault) are blocked or gated.
- File paths stay inside the working directory.
- Secrets are redacted before any log or prompt.
- The child environment is stripped of secret names.

`shell.mode: "off"` turns the shell tool off. The legacy `tools.run_command.sandbox: true` or `"docker"` setting still requires Docker and never falls back to the host. In a non-interactive context, `ask` records the pending permission and the run stops at a safe point.

## Tools

The default allowlist is exactly seven tools. Everything else is opt-in via `agent.tools`.

| Tool | What it does |
|---|---|
| `read_file`, `write_file`, `edit` | File I/O inside the working directory, with diff, backup, and rollback. Hard-blocked paths are refused in every mode. |
| `grep`, `glob`, `list_dir` | Search and listing inside the working directory. |
| `run_command` | Host shell with per-command approval. |
| `question` | Ask the user a structured question during a turn; the answer stays in the timeline. A pending call is bounded by `tools.question.timeoutMs` (default `600000` ms): esc dismisses the whole call, ctrl+c aborts the turn (#910). |
| `move_path`, `delete_path` | Move and delete, with revalidation and hard-block refusal. |
| `lsp`, `pipeline` | Language-server queries. Shell pipelines go through the same gate. |
| `git_status`, `git_diff` | Read-only git views. |
| `todo_write`, `memory_write` | Run plan and persistent memory (`/memory` reads it). |
| `web_search`, `search_and_read`, `web_fetch` | Web access, only when `webSearch` is configured. Results are untrusted and citable as `[n]`. See [Web tools](#web-tools). |
| `task`, `subagent`, `handoff`, `agent_message` | Delegation and messaging between agents. See [Agents](#agents-subagents-and-handoffs). |
| `list_model_candidates` | Model discovery helper. |
| `mcp__<server>__<tool>` | One per tool discovered on each configured MCP server, using the same allowlist. See [MCP](#mcp). |
| `/<skill-name>` | Skills: reusable prompts that only suggest tools the agent already has. See [Skills](#skills). |

Tool output follows a bounded contract (see [`docs/tools-contract.md`](docs/tools-contract.md)): capped, marked `truncated: true`, and classified on failure.

## Agents, subagents, and handoffs

Declare named agents in `astro.config.json`. Each one has its own model, tools (inherited from the main agent when omitted), `systemPrompt`, `permission`, and an optional `when` matcher. The matcher uses closed predicates on `tags`, `provider`, or `model`. The last match wins, one per turn.

```json
"agents": {
  "reviewer": { "model": "openrouter/openai/gpt-4o", "tools": ["read_file", "grep"], "when": { "tags": ["review"] } }
}
```

- The model can spawn bounded subagents at runtime (`subagent` or `task`). Children inherit tools that are a subset of the parent's, and they never spawn grandchildren. Fan-out `task` records each child's execution.
- Concurrency is counted **per account** (`credentialRef`). The default is 2 executions per account, with a physical ceiling of 8 (`agents.maxActive` or `spawn.maxConcurrent`). `astro locks` shows which account is held by which run.
- A failed child leaves one bounded, sanitized `HandoffArtifactV1`: a 512-token brief. The prompt itself is never stored, only its hash. Retries resume at an explicit level. **L1** redoes the work from the brief. **L2** reopens the live child session. **L3** rebuilds from the artifact.
- Communication is parent-mediated by default. `task.bus: true` opts one run into a bounded sibling message bus (`agent_message`), and every message is copied to the parent audit.

## Skills

A skill is a `SKILL.md` (frontmatter plus prompt) stored in `$ASTRO_HOME/skills/<name>/` (user) or `$ASTRO_HOME/projects/<key>/skills/<name>/` (project). Invoke it as `/<name> args`. `$ARGUMENTS` is substituted, and the skill's `permissions.tools` must be a subset of the agent's allowlist. Manage skills with `astro skills <list|show|validate|install|remove|verify>`. Installs are SHA-256 verified. See [`docs/skills.md`](docs/skills.md) and the example in `examples/skills/commit`.

## MCP

Declare servers under `mcpServers`. Supported transports are `stdio`, `sse`, and `http`. Each discovered tool appears as `mcp__<server>__<tool>` and goes through the same allowlist, permission gate, and audit (`mcp.call`, no arguments). In HTTP and SSE headers, reference secrets as `"env:VAR_NAME"`, never as a literal value.

A stdio server is arbitrary code. It runs with a sanitized environment, so trust the directory you run it from. Details: [`docs/mcp.md`](docs/mcp.md).

## Web tools

When `webSearch` is configured (`provider`: `exa`, `brave`, `google`, or `custom`; `apiKeyEnv` names an environment variable; optional ordered `fallback` chain), the agent gets `web_search`, `search_and_read`, and `web_fetch`. Results are deduplicated, compared canonically, citable as `[n]`, and cached per run. Outbound URLs reject loopback, private, and metadata hosts unless `ASTRO_ALLOW_PRIVATE_URLS=1` is set (development only). External content is treated as untrusted data and never executed. Details: [`docs/web-tools.md`](docs/web-tools.md).

## Sessions and state

`$ASTRO_HOME` (default `~/.astro`) holds the vault, the global config, per-project sessions (`projects/<key>/sessions.db`), skills, and TUI preferences (`tui.json`). Directories are `0700`, and state files are `0600`. The project keeps `.astro/` for the ledger, audit log, memory, compaction, exports, outputs, and checkpoints. `/sessions`, `/resume`, `/save`, and `/export` work from the TUI and `astro chat`. Layout details: [`docs/astro-home-layout.md`](docs/astro-home-layout.md).

## How a run works

```mermaid
flowchart LR
  A[Request] --> B[Turn]
  B --> C{Model call}
  C -->|tool requested| D[Allowlist]
  D --> E[Permission gate]
  E --> F[Path confinement]
  F --> G[Tool runs]
  G --> C
  C -->|final answer| H[Ledger and audit]
```

1. **Configuration is resolved.** Code defaults, then the global layer, then the project, then flags. Each layer can only narrow the one before it.
2. **Each turn** sends the conversation to the model and runs the requested tools in order, through the allowlist, the permission gate, and path confinement. A round is one provider call plus its tools.
3. **Every call is recorded.** Each one appends to the ledger (agent, provider, model, tokens, cost) and to the audit log (sanitized decisions and events). The prompt itself is never persisted. Only its hash is.
4. **The run ends** at the final answer, at a declared limit, at a denied approval, or at the budget ceiling. Every stop is a safe point. `resume` replays from the ledger, and `continue` restarts from a checkpoint.
5. **Handoffs** between agents are durable artifacts. They are idempotent by `handoff_id`, verified on receipt, and digest-checked.

## Observability

- **Ledger** (`.astro/ledger.jsonl`): one line per model call with agent, provider, model, tokens in and out, and cost. `astro cost --by-agent` aggregates it.
- **Audit** (`.astro/audit.jsonl`): sanitized events covering approvals, mode changes, spawns, budget decisions, and shell decisions. Shell decisions are logged by command **hash**, never the raw command.
- **Metrics:** `astro serve` exposes `astro_runs_total`, `astro_tokens_total`, `astro_cost_usd_total`, `astro_errors_total`, and step durations at `/metrics` in Prometheus format.
- **Eval and bench:** `astro eval` runs the golden dataset in mock mode as a regression gate in CI. `astro bench` reports latency, tokens per second, and cost per model.

## Security

These guarantees are enforced in code and covered by tests.

| Guarantee | Enforced by |
|---|---|
| Secrets live only in the local vault or in a named environment variable, and are redacted from logs, audit, ledger, errors, and prompts. | [I-03](docs/invariants.md) |
| Tools outside the agent allowlist never run, and denials are audited. | [I-01](docs/invariants.md) |
| File paths stay inside the working directory. Symlinks and junctions are resolved. | [I-11](docs/invariants.md) |
| `.astro/` and `protectedPaths` cannot be written by tools, in any permission mode. | [I-11](docs/invariants.md) |
| The shell runs on the host with per-command approval, a hard block at dispatch, and hashed audit. Docker is opt-in. | [I-03](docs/invariants.md), [I-11](docs/invariants.md) |
| Prompts are never persisted. `run.started` stores only a task hash. | [D-11](docs/decisions.md) |
| Budgets and quotas block before spending in Control. The hard ceiling is physical. | [I-17](docs/invariants.md) |
| Provider, model, or credential changes require approval, including in `bypass`. | [I-08](docs/invariants.md) |

Report security issues privately through the repository's security advisories, not as public issues.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `config_migration_required` on load | A schema 1.x file declares `run.maxTurns`. Confirm the new meaning and set `"version": "2.0.0"` explicitly. See [`docs/adr/`](docs/adr/). `astro config migrate` refuses that document by design. |
| `sandbox_required_for_shell` | The shell tool is off (`shell.mode: "off"`, or legacy `sandbox: false`). Set `shell.mode: "host"` for host execution with approvals. |
| Run stops with `permission.pending` | Non-interactive `ask` cannot approve. Re-run in a TTY, use `--permission-mode`, or set `permissions.mode`. |
| `account_locked` or stuck runs | `astro locks` shows live executions per account. `astro locks release <run> [--force]` frees them. |
| Setup did not run, or you want it again | Run `astro setup --yes` to create the missing configuration layer. |
| Anything unclear | `astro doctor`. Add `--json` for machines, `--online` for network checks, or `--fix` for safe repairs. |

## Current limitations

- **Alpha status.** The CLI, config schema, and TUI contracts can change between releases. Migrations are explicit (`astro config migrate`).
- Path confinement collapses `..` lexically before `realpath` (follow-up F-00, see [`docs/invariants.md`](docs/invariants.md)).
- MCP `tools/call` is at-least-once on transport reconnect, so a tool may run twice. Plugins do not yet run in a separate process (I-13, partial).
- Declared agent roles (planner and writer split) are still maturing (#58). Some invariants are marked partial in `docs/invariants.md`.

## Development

```bash
bun install --frozen-lockfile
bun run dev         # open the TUI from source, no build
bun test            # full suite
bun run typecheck   # tsc --noEmit
bun run build       # build dist/cli.js and dist/launcher.js
bun run smoke       # build, then validate the Node launcher without Bun on PATH
bun run smoke:packed
bun run smoke:subagent  # real dev-path smoke: two subagent provider requests must overlap
bun run doctor      # local diagnostics, no network
bun link            # after a build, point the global astro at this checkout
```

Ready-made examples live in [`examples/`](examples): an Ollama provider (`provider-ollama/`), a skill (`skills/commit`), and a plugin tool (`tool-sql/`). Before a pull request, `bun test` and `bun run typecheck` must pass. Changes are test-driven: the failing test lands before the fix. The flow is in [`docs/workflow.md`](docs/workflow.md).

<p align="center">
  <img src="docs/assets/banner-docs.png" alt="" width="900">
</p>

## Documentation

[`docs/INDEX.md`](docs/INDEX.md) is the map, with one row per subject, so you open only what the task needs. Start with:

| File | Contents |
|---|---|
| [`docs/implementation-guide.md`](docs/implementation-guide.md) | Implementing an issue end to end: TDD, branch, PR, double review, merge. |
| [`docs/invariants.md`](docs/invariants.md) | Invariants I-01 onward, mapped to code. |
| [`docs/decisions.md`](docs/decisions.md) | Decisions D-01 onward. |
| [`docs/adr/`](docs/adr/) | Architecture decision records. |
| [`docs/config-parity.md`](docs/config-parity.md) | Configuration ownership, parity, and precedence. |
| [`docs/tui-layout.md`](docs/tui-layout.md) | TUI zones, states, and bindings. |
| [`docs/subagents-migration.md`](docs/subagents-migration.md) | Background subagents (#680): what changed, limits, and how to migrate configs. |
| [`docs/alpha.6-roadmap.md`](docs/alpha.6-roadmap.md) | Roadmap alpha.6 — shipped 2026-12-14 (milestone #4 closed). The active plan is the [alpha.7 milestone](https://github.com/UmTioAii/ASTRO-Harness/milestone/5). |
| [`docs/alpha.5-roadmap.md`](docs/alpha.5-roadmap.md) | History: the alpha.5 package (shipped, #903). |
| [`docs/roadmap.md`](docs/roadmap.md) | History: completed phases F0 to F7. |

## Contributing

Contributions are welcome. Read [`CONTRIBUTING.md`](CONTRIBUTING.md) first. In short: one issue per change, one branch per item, a test-first pull request with two independent reviews, and a squash merge. New artifacts are written in English.

## License

MIT. See [`LICENSE`](LICENSE).
