# Complementary roadmap — layers 0 to 3

> History, not the current plan. These layers belong to the F0–F7 era; alpha.5 shipped (#903); the active plan is `docs/alpha.6-roadmap.md`.

Purpose: planned items of the foundation, interface, capabilities and polish layers, with
dependencies and blockers.

| Covers | Does not cover |
|---|---|
| F-xx (Layer 0), T1–T4, C1–C7, P-01–P-04 | Completed phases (in `docs/roadmap.md`) |

## Layers

| Layer | Content | Milestone |
|---|---|---|
| 0 — foundation | F-00 to F-22 | M0 foundation |
| 1 — interface | T1–T4 (#62–#65) | M1 interface |
| 2 — capabilities | C1–C7 (#55–#61) | M2 capabilities |
| 3 — polish | P-01–P-04 | M3 polish |

Possible statuses: `done`, `in progress`, `planned`, `blocked`; the status may carry detail
after a colon.

## Layer 0 — foundation

| ID | Title | Status | Issue | Depends on | Blocks |
|---|---|---|---|---|---|
| F-00 | Rebase of the security fixes (inherited env in run_command; symlink escape in read_file) | done | #67 | — | C2, C3 |
| F-01 | Action policy per error class (D-14/D-18) | done | #69 | — | C6 |
| F-02 | Ledger with schemaVersion, execution state and call hashes | done | #73 | ADR-0002 | F-03, F-04, F-05, F-06, F-07, F-08, F-17, F-19, F-22, C7, T4 |
| F-03 | Idempotency of tool calls by deterministic `call_id` | done | #88 | F-02 | F-06, F-10, F-20, C2, C6 |
| F-04 | Write snapshots in write_file (bridge; deprecation via ADR) | planned | — | F-02 | F-16 |
| F-05 | Per-task execution limits with physical cut (I-17) | planned | — | F-02 | C4, C7 |
| F-06 | Consistent cancellation and explicit resume (I-19) | planned | — | F-02, F-03 | F-19, T2 |
| F-07 | Capability matrix per model, consulted before the choice | done | #81 | F-02 | F-08, C4, C6, F-27 |
| F-08 | Context overflow strategy with per-provider counting (D-22) | in progress | #136, #134 | F-02, F-07 | T1 |
| F-09 | Sanitization of external content before logging and before entering the context | done | #70 | — | C2, C3, F-11 |
| F-10 | Extended manifest: `idempotent` and `sideEffects` (I-12) | done | #93 | F-03 | C1, C2, F-14, F-15, F-16 |
| F-11 | Per-tool output limits with truncation metadata | in progress | #133 | F-09 | F-14, F-15, C3 |
| F-12 | ADR for runtime dependencies | done | #63 | — | T2 |
| F-14 | Structured `git_status` and `git_diff` | done | #537 | F-11 | C5, T3 |
| F-15 | `run_tests` (source of the completion gate) | done | #538 | F-11 | C5 |
| F-16 | Atomic multi-file `apply_patch` (target of I-16) | planned | — | F-04, F-09 | ADR deprecating write_file |
| F-17 | `todo_write` (handoff checkpoint) | done | #539 | F-02 | C4, T2 |
| F-18 | Confirmation gate via the approval bridge (no model-facing `ask_user`) | done | #306 | — | — |
| F-19 | Approval gate for credential/provider/model switch (I-08, D-12 ladder) | planned | — | F-02, F-06 | C6 |
| F-20 | Deterministic micro-compaction of tool results | planned | — | F-02, F-03 | F-21 |
| F-21 | Context checkpoint with identifier-preservation verification | planned | — | F-17, F-20 | T4 |
| F-22 | Session event log and deterministic resume (core of T4) | planned | — | F-02, F-06 | T4 |
| F-23 | HandoffArtifact v1: durable artifact with deterministic handoff_id and ledger checkpoint (ADR-0006) | done | #75 | F-02, ADR-0006 | F-24, F-25, F-26, C4 |
| F-24 | Handoff with receive ack, timeout and resume of pending items | done | #76 | F-23, F-06 | C4 |
| F-25 | Structured handoff compaction with source_refs and artifact validation | done | #77 | F-23, F-09 | C4 |
| F-26 | Single-lane lock: CAS per handoff_id and verifier on reception | done | #78 | F-23, F-03 | C4 |
| F-27 | Declarative model pool: modelPool section, profile → model, `astro pool list` (ADR-0007) | done | #82 | F-07, ADR-0007 | F-28, F-29, C4 |
| F-28 | AgentManager: agent lifecycle with profile and `astro agents list` | done | #83 | F-27 | F-29 |
| F-29 | Runtime with pool: profile at startup and at handoff; `profile` in the ledger; no from/to_profile in the artifact | done | #84 | F-27, F-28, F-23, F-24, F-25, F-26 | F-30, C4 |
| F-30 | Cost attributed per agent with profile granularity and `astro cost --by-agent` | done | #85 | F-29 | F-31 |
| F-31 | Health and fallback per profile extending C6 (ADR-0007) | done | #86 | F-30, C6 | — |

Note: F-13 (`glob`) was left out because it was not confirmed as a gap in the differentiators
(multi-agent, multi-provider, communication). It came back as its own issue and was delivered
in #534: `src/tools/glob.ts`, `Bun.Glob` with no new dependency, `class: read_common`, confined
to the `cwd` (I-11), cap of 500 with a warning and `truncated: true`, `.git`/`node_modules`
excluded by default with `includeIgnored`.

## Layer 1 — interface

| ID | Title | Status | Issue | Depends on | Blocks |
|---|---|---|---|---|---|
| T1 | Minimal REPL with no new dependency | done | #62 | - | T2 |
| T2 | TUI with a terminal library; confirmation profiles; task panel | in progress | #63 | F-06, F-12, F-17 | T3, T4 |
| T3 | Streaming, themes and diff viewer | planned | #64 | T2, F-14 | — |
| T4 | Sessions and memory with defined scope | planned | #65 | T2, F-21, F-22 | P-02, P-03 |

## Layer 2 — capabilities

| ID | Title | Status | Issue | Depends on | Blocks |
|---|---|---|---|---|---|
| C1 | Skills with manifest and permissions (I-14) | done | #55 | F-02, F-10 | — |
| C2 | MCP client with namespace and untrusted output (I-15) | done: `src/mcp/` | #56 | F-00, F-03, F-09, F-10 | — |
| C3 | `web_search` and `web_fetch` with internal-destination blocking | done: `src/tools/web-search.ts`, `src/tools/web-fetch.ts` | #57 | F-00, F-09, F-11 | — |
| C4 | Agent profiles, subagents with smaller scope (I-02) and blackboard via the orchestrator (I-18) | planned | #58 | F-02, F-05, F-07, F-17, F-23, F-24, F-25, F-26 | P-02 |
| C5 | Deterministic completion gate and golden tasks with N runs | in progress: golden 65/65, bench, integration and coverage delivered; the completion gate is missing | #59 | F-14, F-15 | P-01, P-04 |
| C6 | Fallback, key pool with cooldown, equivalence classes (I-22) | done | #60 | F-01, F-03, F-07, F-19 | P-01 |
| C7 | Reorganized modules, per-session budget, environment profiles | in progress: `src/core`, `src/providers`, `src/doctor.ts`, `src/tools`, `src/skills` and `src/mcp` delivered; per-session budget, environment profiles and event bus pending | #61 | F-02, F-05 | P-01 |

C4 includes the blackboard between agents as sub-items: typed entries (`fact`, `decision`,
`task`, `question`, `artifact`, `result`), full provenance (agent, provider, model, step,
`call_id`, hashes of the source files), staleness by hash, per-agent projection with a token
budget, conflict resolution between entries, and external content marked as untrusted (never
automatically promoted to `decision`).

## Layer 3 — polish

| ID | Title | Status | Issue | Depends on | Blocks |
|---|---|---|---|---|---|
| P-01 | Routing by cost, latency, quality or rotation | blocked | — | C5, C6, C7 | — |
| P-02 | Structured multi-agent memory (inbox JSONL) | blocked | — | C4, T4 | — |
| P-03 | Event store and multi-agent session replay | blocked | — | F-02, T4 | — |
| P-04 | Additional checks in the completion gate | blocked | — | C5 | — |

## Execution order

| Order | Items |
|---|---|
| 1 | F-00; in parallel: F-01, F-09, ADR-0002 (ledger), ADR-0001 (dependencies, F-12) |
| 2 | F-02 (after ADR-0002) |
| 3 | F-03, F-07, F-10; F-27 (after F-07, ADR-0007) |
| 4 | F-04, F-05, F-06, F-08, F-11; F-28 (after F-27) |
| 5 | F-14, F-15, F-16, F-17 |
| 6 | F-19, F-20, F-21, F-22; F-23 (after ADR-0006, preferably after F-27 for from/to_profile); F-29 (after F-23..F-26, F-28); F-30 (after F-29) |
| 7 | T1 in parallel with Layer 0; F-24 (after F-23, F-06), F-25 (after F-23, F-09), F-26 (after F-23, F-03) |
| 8 | T2 (after F-06, F-12, F-17); T3 (after T2, F-14); T4 (after T2, F-21, F-22) |
| 9 | C1, C2, C3; C4, C6; C5; C7; F-31 (after C6, F-30) |
| 10 | P-01 to P-04 (after C5, C6, C7) |

## ADRs needed

| ADR | Subject | Before |
|---|---|---|
| ADR-0001 | Runtime dependencies — accepted in `docs/adr/0001-ink-tui-dependencia-de-runtime.md` | T2 |
| ADR-0002 | Integer `schemaVersion` of the ledger (config keeps semver, `src/config.ts:129`) | F-02 |
| ADR-0003 | Module structure | C7 |
| ADR-0004 | Execution profiles per environment | C7 |
| ADR-0005 | Deprecation of direct `write_file` in favor of `apply_patch` (I-16) | F-04, F-16 |
| ADR-0006 | Durable handoff artifact (HandoffArtifact v1) in the ledger | F-23 |
| ADR-0007 | Declarative model pool (profile → model, no duplicated pricing) | F-27 |

ADR-0003, ADR-0004, ADR-0005 (listed above as needed) were never written, and neither were ADR-0032 and ADR-0039 later — those IDs are retired. ADR numbers are stable and never reused, so the gaps in `docs/adr/` are expected, not missing files.
