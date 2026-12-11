# alpha.5 roadmap — realignment

> History: shipped in #903. The active plan is `docs/alpha.6-roadmap.md`. Issues, ADRs
> and specs are linked in §6; the phase table below remains the product contract.
> The F0–F7 history lives in `docs/roadmap.md`.

This document exists because the harness had drifted off course. It is not a task list: it is
the product contract, and each phase below derives from it.

## 1. Mission

ASTRO is a **governance** harness: cost, tokens, quota, response and trail under control, with
good tools and multi-agent over multi-model, multi-provider.

The differentiator is not "having chat". It is the user being able to answer, at any moment:
*how much I spent, who I talked to, what the agent saw, what it did and why.* A harness that
only chats already exists for free.

## 2. Two audiences, explicit

The harness has **two** usage profiles. They are not "difficulty levels": they are different
contracts.

| | **Default** (regular user) | **Control** (wants control) |
|---|---|---|
| Wants | to use the LLM and solve the task | to control cost, model, limit, account, policy |
| Sees turn/round numbers? | **never** | in `/config`, `/usage` and in the report |
| Cost on screen | **yes, when the model has a registered price**; hidden when free or price unknown | yes, per turn/session/week/month, with and without price |
| Configures in `/config` | model, provider, theme, permission, trusted folder | everything in Default **plus** budget, quota, turn ceiling, rounds (advanced), fallback, multi-agent |
| Product default | **it is** | must be chosen explicitly |

**Product decision:** the product default is **Default**. #607 already delivered the switch
(`DEFAULT_PRESET = "default"`, `src/core/config.ts:145`); Control is explicit opt-in, with a
warning in `/config` that it exposes limits and cost.

### Switching profiles

- `/config preset control` (or `astro config preset control`) promotes the project to
  Control, with a confirmation listing what starts to exist: budget, quota, turn ceiling,
  round valve and detailed cost. Reversible with `preset default`.
- It is written to the project's `astro.config.json`; `--global` applies everywhere.
- The active profile shows in the footer. In Default there is no shortcut to Control outside
  `/config` — promotion is an explicit act, not an accidental click.

### Initial setup (first run)

Full contract and acceptance criteria in
`docs/superpowers/specs/2026-11-21-setup-wizard.md` (#611). Summary: it always runs on the
first execution and per layer (global/project), absorbs `ensureFirstRunConfig` (#559), writes
nothing without a TTY and reuses the existing provider wizard instead of creating a third flow.

## 3. The limits model, chewed up

Three things, three scopes. None of them is "amount of work": they are **event counters**.

| Event | Definition | Scope | Who counts it today |
|---|---|---|---|
| **Turn** | your prompt → final answer. Contains N model calls and M tools. | session | `#turns` (`src/chat/agent-session.ts:200`) — **no ceiling** |
| **Round** | one model call + the tools it requested | within a turn | `for (let step…)` (`src/core/session.ts:503`) — **is the current ceiling** |
| **Tool** | one tool execution | within a round | has no counter of its own |

### Concrete example

Request: *"refactor module X"*. The model calls the LLM 14 times and runs 31 tools before
answering.

- That is **1 turn**, with **14 rounds** and **31 tools**.
- Today: `agent.maxSteps = 500` counts the 14 rounds. A turn that needs 600 rounds **dies in
  the middle of the reasoning** and the session can have infinite turns.
- New: `run.maxTurns = 500` counts **turns**; the round valve only exists to say "this turn
  went into a loop".

### Why the two do not fight

They do not compete: they **multiply**. The worst case is `turns × rounds`, and no normal usage
delta gets close to either of them. The rule that avoids the conflict:

- **Turn is policy** — it talks to the user, appears in Control, disappears in Default.
- **Round is a safety valve** — it is not a budget; it fires only when the turn does not
  converge. The main loop detection remains `noProgressSegments` (ADR-0014); the valve is the
  last resort.
- Setting a low round limit is possible in Control, but `/config` warns that it cuts
  legitimate reasoning.

### Naming decision in code

`step` is the wrong name for round and collides with SDK vocabulary (the OpenAI Agents SDK
`max_turns` counts LLM calls, exactly our round). Rename `step` → `round` in code and
diagnostics; `turn` stays reserved for the turn.

## 4. No counter in the conversation

Explicit decision: **the TUIX does not show step, round or tool counts.**

What it shows:
- the timeline (prompt → collapsible reasoning → tools with state → answer);
- an activity indicator, without a number;
- when a limit is **reached**, a human sentence: *"stopped here: this task did not converge"*,
  with the possible action (`/config`, continue, see report);
- cost in Default when there is a registered price; windows and detailed counters only in
  Control.

Progress numbers live in `/usage`, `/config`, in the report and in the audit — never in the
conversation.

### `/usage`

Default and Control show input, output and written tokens and the accumulated cost of the model
and the session. Control adds turns/rounds, windows (session/week/month) and remaining budget;
Default never shows counters. A model without a registered price shows `n/a`, without breaking
the sum.

## 5. References and what we adapt

| Source | What it has | What we adopt | What we **do not** copy |
|---|---|---|---|
| OpenAI Agents SDK | `max_turns` per run, `None` disables it, `MaxTurnsExceeded` with a handler that returns a controlled answer | typed error + handler that closes the turn with a human message instead of a stack | exposing `max_turns` as a user config knob |
| external reference A | config with `tool_output`, `compaction`, `subagent_depth`, `permissions`; **zero** loop knobs | the idea: the loop belongs to the harness; the user configures output, context and policy | the config form (JSONC with `$schema`) — our ADR-0028 already defines ours |
| Claude Code | `--max-turns` as a non-interactive execution flag | flag for script/CI mode, where there is no human to decide | turning that into project config |
| external reference A — catalog | `providers/<vendor>.ts` is transport only; facts come from the models.dev snapshot (`core/src/models-dev/snapshot.txt`) | the transport ≠ facts separation | depending on an external snapshot: we want curation (effort/tools) |
| external reference A — subagent | background child session, `sessionID` returned immediately, `<background-result>` notice when idle, `subagent` with the same `sessionID` for follow-up, `subagent_depth` default 1 | the child does not block the parent; the child is resumable; depth 1 | always running in background: we want foreground when the parent depends on the result |
| external reference A — retry | 429 `retry-after` with a 15 min cap, exponential 2s→10s, 10 attempts, jitter, a separate budget for unreachable network (`model-retry.ts`) | a reactive backstop identical in spirit | — |
| external reference B — catalog | `src/integrations/models/<family>.ts` with `defineModel` + capability flags | typed curation per family | `brandId`/`classification` as separate axes: we do not need them |
| external reference B — agents | `agentRouting` (agent type → model/provider key) and `agentModels` (route with or without its own credential); `maxSteps` in the frontmatter that, when exceeded, **asks the child for a summary** | routing per agent and forced summary instead of death | API key in `settings.json` in plain text |
| external reference B — smart routing | classifies the turn as simple/strong, one decision per turn, off by default | "one decision per unit, no flapping" | heuristic classifier by prompt size: we have explicit `modelRouting` |
| Anthropic — multi-agent | orchestrator + workers; brief with objective, output format, tools and boundaries; effort rules by task size; cost of 15× tokens vs chat; failure from "excessive updates" between agents | mandatory brief, effort scale, explicit cost and message ceiling between children | parallelism as the default: in code, most tasks are not parallelizable |
| OpenAI Agents SDK — handoff | handoff is a **tool** (`transfer_to_<agent>`), transfers the conversation, with `input_filter` to decide what the receiver sees | handoff as an explicit tool and a filter of what crosses over | transferring the entire history: our child is born with a brief, not a transcript |
| A2A (protocol) | `Task` (lifecycle), `Message`, `Part`, `Artifact`; streaming and webhook | the artifact/task vocabulary; the artifact is the result container | HTTP transport and Agent Card: we are a local process, not a federation |

House rule: **their idea, organization and code; our implementation**, adapted to our contract
(ADR, invariants I-01/I-03/I-11, deny-by-default allowlist).

## 6. Phases and specs

Each phase has its own spec, and the spec owns the contract. This document keeps the order,
the decisions and the risks; the implementable detail lives in the specs.

```
P0   limits contract + Default/Control profile
 |
P0.5 host shell (no Docker): rules + scanner + approval
 |
P1   timeline foundation (per-turn events)
 |
P2   TUIX (backbone) ──── P3  model catalog + adapters
 |                          |
 |                          P4  agents, subagents, concurrency
P5   tools
 |
P5.5 web (search + fetch)
 |
P6   security/CI carry-over
 |
P7   docs, README and public repo
```

**Order:** P0 and P0.5 first (contract), **P2 in parallel with P3/P4** because the TUIX is the
backbone and cannot wait for the catalog, **P5/P5.5 after**, **P7 was last** (translating a
document that still changes is waste).

| ID/phase | Issue | Status | Spec | ADR | Depends on |
|---|---|---|---|---|---|
| S1/P0 | [#594](https://github.com/UmTioAii/ASTRO-Harness/issues/594) | done | `2026-11-21-limits-and-profiles.md` | [ADR-0033](adr/0033-turn-round-limits-and-profiles.md) | — |
| S1b/P0 | [#611](https://github.com/UmTioAii/ASTRO-Harness/issues/611) | done (implemented in [#627](https://github.com/UmTioAii/ASTRO-Harness/pull/627)) | `2026-11-21-setup-wizard.md` | — | #594 |
| S2/P0.5 | [#599](https://github.com/UmTioAii/ASTRO-Harness/issues/599) | done | `2026-11-21-host-shell.md` | [ADR-0034](adr/0034-host-shell-default-consent-audit.md), supersedes [ADR-0031](adr/0031-shell-no-host-com-aprovacao-por-comando.md) | #594 |
| S5a/P1 | [#600](https://github.com/UmTioAii/ASTRO-Harness/issues/600) | done | `2026-11-21-turn-events.md` | [ADR-0020](adr/0020-event-bus-contrato-timeline.md) | #594 |
| S5/P2 | [#595](https://github.com/UmTioAii/ASTRO-Harness/issues/595) | done | `2026-11-21-tuix-design.md` | [ADR-0035](adr/0035-tui-timeline.md) | #594, #600 |
| S3/P3 | [#601](https://github.com/UmTioAii/ASTRO-Harness/issues/601) | done | `2026-11-21-model-catalog.md` | — | #594 |
| S4/P4 | [#602](https://github.com/UmTioAii/ASTRO-Harness/issues/602) | done | `2026-11-21-agents-and-handoff.md` | [ADR-0036](adr/0036-agents-handoff-and-resume-levels.md), [ADR-0037](adr/0037-per-account-concurrency-and-bounded-agents.md) | #594, #601 |
| S6/P5 | [#603](https://github.com/UmTioAii/ASTRO-Harness/issues/603) | done | `2026-11-21-tools-contract.md` | — | — |
| S7/P5.5 | [#604](https://github.com/UmTioAii/ASTRO-Harness/issues/604) | done | `2026-11-21-web-tools.md` | — | #603 |
| P6 | [#605](https://github.com/UmTioAii/ASTRO-Harness/issues/605) | done | `2026-11-21-carry-over.md` | — | #604 |
| S8/P7 | [#606](https://github.com/UmTioAii/ASTRO-Harness/issues/606) | done | `2026-11-21-docs-and-public-repo.md` | — | all |

Specs in `docs/superpowers/specs/`; ADRs in `docs/adr/`. P0 through P7 are done. The milestone
corrections #611, #629, #635, #650 and #661 are all closed.
Acceptance criteria and the owning ADR stay in the spec/issue that owns the contract.

### Deliveries after the specs

| Issue | Delivery | ADR / doc |
|---|---|---|
| [#714](https://github.com/UmTioAii/ASTRO-Harness/issues/714) | blocked shell commands ask instead of hard-deny | [ADR-0038](adr/0038-blocked-shell-commands-ask.md) |
| [#668](https://github.com/UmTioAii/ASTRO-Harness/issues/668) | provider, model and credential lifecycle | [ADR-0040](adr/0040-credential-export-policy.md), [ADR-0041](adr/0041-provider-model-credential-lifecycle.md) |
| [#680](https://github.com/UmTioAii/ASTRO-Harness/issues/680) | bounded background subagents | `docs/superpowers/plans/2026-11-26-subagents.md` |
| [#719](https://github.com/UmTioAii/ASTRO-Harness/issues/719) | TUIX rescue contract, one file per block | `docs/tuix-rescue-roadmap.md` |
| [#739](https://github.com/UmTioAii/ASTRO-Harness/issues/739) | `question` tool and TUIX timeline identity | `docs/superpowers/specs/2026-12-01-tuix-question-design.md` |
| [#766](https://github.com/UmTioAii/ASTRO-Harness/issues/766) | model cards as the single runtime source | `docs/superpowers/specs/2026-12-01-model-cards-runtime-authority.md` |
| [#753](https://github.com/UmTioAii/ASTRO-Harness/issues/753) | OpenRouter preset model cards | `docs/provider-cards.md` |
| [#754](https://github.com/UmTioAii/ASTRO-Harness/issues/754) | Codex OAuth preset model cards, `gpt-5.5` retired | `docs/provider-cards.md` |
| [#755](https://github.com/UmTioAii/ASTRO-Harness/issues/755) | NVIDIA NIM preset model cards | `docs/provider-cards.md` |
| [#781](https://github.com/UmTioAii/ASTRO-Harness/issues/781) | alpha.6 roadmap with the resolved lifecycle decisions | `docs/alpha.6-roadmap.md` (`docs/alpha.6-provider-lifecycle.md` is its external-review input) |

### P6 — verified carry-over

Acceptance criteria in `docs/superpowers/specs/2026-11-21-carry-over.md`. Four items:
vault lock on read-modify-write, redaction on the first whitespace, `powershell` via PATH,
and CI without tag execution and without `bun audit`.

Discarded after verification: alternative IPv4 in the URL guard (`URL` canonicalizes),
`bypass` without prompt (later adopted by ADR-0038/#714: free pass behind the risk
banner, env gate removed), "AGENTS says zero
deps" (the doc already declares Ink/React as the exception).

### Existing contracts this package changes

| Document | What changes |
|---|---|
| `docs/adr/0014` and `docs/adr/0030` | lose "turn is the unit of interaction, not of limit" (P0, ADR-0033) |
| `docs/adr/0031` | superseded: host shell by default; Docker stays inactive and only the legacy alias keeps the old meaning (P0.5, ADR-0034) |
| `docs/adr/0033` | shell line: `shell.mode` is `host`/`off`; legacy `sandbox` keeps the schema 1 meaning, except `"auto"`/absent, which become host by alpha.5 decision (P0.5, ADR-0034) |
| `docs/adr/0028` "Security guards" | no alias or migration lowers the effective value of a security key; the shell alias obeys (P0.5) |
| `docs/invariants.md` I-11 | rewritten: host shell with per-command approval is the default; `sandbox: true`/`"docker"` still requires Docker (P0.5, ADR-0034) |
| `docs/adr/0009` A4 | revoked: per-account concurrency with summed reservation (P4, ADR-0037) |
| `docs/adr/0008` | the child's `maxTurns` alias now means turns (P0) |
| `docs/tui-layout.md` | rewritten in the P2 PR, not in P7 |
| `docs/provider-cards.md` | gains the facts layer (P3) |
| `docs/security-threat-matrix.md` | rewritten in the P0.5 PR |
| `docs/config-parity.md` | schema 2.0.0 and the aliases (P0) |

## 7. Process

- At most two issues **in progress** at a time; the rest stay planned. The next pair only
  starts when both are merged, respecting the dependencies in the table.
- Two fresh-context reviews per PR, with declared mutation.
- Target 200 lines, ceiling 400 with justification.
- New ADR for: limits and profiles (0033), host shell (0034, supersedes 0031), timeline and
  events (0035), agents and handoff (0036), per-account concurrency (0037, supersedes A4 of
  0009).
- Observable RED in every issue; full suite + typecheck green to close.

## 8. Decisions

Resolved:

1. **Profile**: `preset: "default" | "control"`, with **default** as the product default
   (`simple` accepted as alias) and explicit switch via `/config preset control`.
2. **`run.maxTurns`**: default **500**, with 250 / 500 / 1000 / unlimited (spend warning).
3. **Round valve**: default **500**, with 100 / 200 / 500 / unlimited (spend and loop
   warning).
4. **Setup**: always on first run and per layer (global/project); short flow when the
   provider comes from the environment, with an option to switch; without TTY it neither asks
   nor writes.
5. **Cost in Default**: shown when the model has a registered price.
6. **Shell scanner**: own tokenizer, no dependency.
7. **`always`**: writes the prefix rule to the **project**.
8. **Shell and permission**: allowlist pre-approves, everything else asks (including
   dangerous); the harness does not block, it warns; risk consent at setup; `bypass` is a
   free pass behind the persistent risk warning (ADR-0038/#714: the `ASTRO_HOST_SHELL_CONFIRM_BYPASS`
   env gate is removed and `astro doctor` flags it as obsolete).
9. **TUIX**: rewrite `src/tui` in place, no `v2` behind a flag.
10. **Catalog**: typed TS, in three layers — `src/models/catalog.ts` (model facts, single
    file) + `src/providers/<p>/<p>_models.ts` (offer/price + `overrides`, the name that
    already exists in #553) + `adapter.ts` (transport/limits).
11. **Concurrency**: **2 agents per provider** in both profiles (ceiling = number of
    registered providers), editable in `/config`; Control adjusts per provider, with budget
    and ledger as the brake. No proactive RPM/TPM limiter in this phase — the reactive retry
    covers it.
12. **Subagent return**: the happy path returns a **summary** (not persisted); handoff
    artifact only on exception, at the 512-token compact level.
13. **Resume**: explicit `task.resume` (L2); automatic L3; L1 only at the parent's request.
14. **Children talking**: bus per run, direct addressing, no broadcast, bounded, with a copy
    of every message to the parent and the artifact as payload.
15. **Depth**: **1, no grandchildren, in both profiles** — not configurable.
16. **Quantity**: explicit user request > `/config` > 2. The model **asks**, the harness
    grants up to the ceiling and records `agent.spawn` (requested, granted, reason). Free
    text in the prompt is not expanded by harness heuristics.

Resolved by the audit:

17. **Schema 2.0.0**: `run.maxTurns` comes back with a new meaning, so a `1.x` config that
    declares the key **fails** and asks for explicit version confirmation. Never silently
    reinterpret.
18. **Alias, not rewrite**: the old key (`agent.maxSteps`, `sandbox`) carries over with a
    warning; `config migrate` does not rewrite the user's value (ADR-0028 contract kept).
19. **Docker inactive**: `shell.mode` only accepts `"host"` or `"off"` in alpha.5; the Docker
    path stays in code, not selectable, with tests. A legacy `sandbox` keeps the schema 1
    meaning (`true`/`"docker"` refuse without Docker), because an alias never lowers security.
    Re-enabling or removing it is a post-release issue.
20. **Concurrency revokes ADR-0009/A4**: exclusivity per credential becomes controlled
    concurrency per account, with budget reservation summed per account. ADR-0037.
21. **Language**: English is the repository language — docs, ADRs, README, UI, errors and new
    code. Only the chat stays in pt-BR. A legacy comment is translated when its file is
    touched, without a dedicated sweep; it does not block the release or the announcement.
    The single tracked exception — this roadmap and the `2026-11-21-*.md` specs stayed in
    Portuguese until the P7 translation (#606) — was lifted by #606.

No pending decisions. The roadmap is closed to become issues.

## 9. Audit (2026-11-21)

Method: each reference checked in file and line; each asserted contract confronted with the
ADR/doc that owns the subject; feasibility checked against the real code; sustainability
measured (size, tests, coupling).

**References checked at the planning commit and updated when #607/#608 moved the code.**
`agent-session.ts:200`, `config.ts:145`, `session.ts:503`, `fan-out.ts:94`,
`openai-compat.ts:314`, `sanitize-external.ts:54`, `task.ts:3`, `run.tsx:212`, `vault.ts:76`,
`compact.ts:16`, `spawn.ts:297`, plus `config.ts:105-125`, `config.ts:1325-1338`,
`session.ts:196-204`.

**Corrected in this document:** two phases **missing** from the package although requested —
web (`web_search`/`web_fetch`, now P5.5) and docs/README/public repo (now P7); `maxTurns`
collision (rounds × turns), contradiction with `config-parity.md:99`/ADR-0028 about
migration, missing title in the P1 section, `models.ts` name against
`docs/provider-cards.md`, RED count (2 → 5), and the three ADR conflicts (0014/0030, 0031,
0009).

**Accepted risks, with reason:**

| Risk | Why it stays |
|---|---|
| Document of ~316 lines against the 150 limit | it is a temporary plan: as each phase merges, it swaps its own entry for a summary and the ADR link. The size drops by itself. It is already in `docs/INDEX.md` with the exception recorded |
| TUIX touches 33 test files (~6.2k lines; `tui-app.test.tsx` has 1718) | a visual rewrite breaks snapshots by definition; the cost is declared in the issue, not discovered in the PR |
| Own shell scanner is new security code | fail-closed + dedicated test matrix; without it, it does not go in |
| Concurrency doubles concurrent spend | it is the reason the reservation sums per account (decision 20) |
| 11 phase specs in §6 + the ADRs each row links (~1.2k new doc lines; `docs/superpowers/specs/` holds 17 files today incl. later design specs) | one owner per subject; ADR ≤60 lines, spec ≤150 |
