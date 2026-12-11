# Roadmap — completed phases

> History, not the current plan. F0–F7 are closed; alpha.5 shipped (#903); the active plan is `docs/alpha.6-roadmap.md`.

Purpose: a verifiable record of phases F0–F7, with issue, PR and closing commit.

> Note on the `Closing` column: those SHAs come from the pre-squash history. Since D-16 the repo keeps only squash commits on `main`, so they do not resolve with `git cat-file` there (all 42 fail today) — verify each delivery through the linked issue/PR instead (e.g. PRs #28–#54 are merged). The F0–F2 rows predate the issue/PR linkage (Issue `—`): their bare SHAs are historical only, with no resolvable artifact.

| Covers | Does not cover |
|---|---|
| F0–F7 (history, status `done`) | Planned items (in `docs/roadmap-complementar.md`) |

## F0 — Foundation

| ID | Delivery | Issue | Status | Closing |
|---|---|---|---|---|
| F0 | Public repo, CI, `src/`+`tests/` structure | — | done | da85bad |
| F0 | Project name | — | done | 37ff8b6 |

## F1 — Providers and config

| ID | Delivery | Issue | Status | Closing |
|---|---|---|---|---|
| F1 | Validated config, tags and defaults | — | done | c8973ed |
| F1 | Model registry with status | — | done | d320657 |
| F1 | openai-compat provider | — | done | 1b18e27 |
| F1 | Secret redaction in provider errors | — | done | 81311c9 |
| F1 | codex-oauth provider | — | done | f4ffb5e |

## F2 — Single agent

| ID | Delivery | Issue | Status | Closing |
|---|---|---|---|---|
| F2 | Sanitized append-only audit | — | done | 7cd6e6a |
| F2 | Usage ledger with cost | — | done | 375c683 |
| F2 | Tools with confinement and timeout | — | done | 47f0f17 |
| F2 | Session with tool loop | — | done | 50f34ef |
| F2 | End-to-end CLI run | — | done | e2df3c9 |
| F2 | Secret metadata redaction | — | done | 55ffaff |
| F2 | F2 golden task | — | done | d94ba5b |
| F2 | Integrated F2 core | — | done | 566bc7f |

## F3 — Multi-agent

| ID | Delivery | Issue | Status | Closing |
|---|---|---|---|---|
| F3-1 | Agent registry in config | #1 | done | PR #28 (7bc751b) |
| F3-2 | Handoff protocol between agents | #2 | done | PR #29 (e4604df) |
| F3-3 | Ledger/audit per agent in the same run | #3 | done | PR #30 (08681f8) |
| F3-4 | Orchestrator with dual maxSteps | #4 | done | PR #31 (2c7b193) |
| F3-5 | Tool isolation per agent | #5 | done | PR #32 (3cbfd5d) |

## F4 — Tooling

| ID | Delivery | Issue | Status | Closing |
|---|---|---|---|---|
| F4-1 | grep | #6 | done | PR #33 (9b4cb9e) |
| F4-2 | list_dir | #7 | done | PR #34 (1c3bf2c) |
| F4-3 | edit (diff with backup and rollback) | #8 | done | PR #35 (4470a29) |
| F4-4 | lsp (analysis via the native TS compiler) | #9 | done | PR #36 (12f90df) |
| F4-5 | pipeline (composition with allowlist) | #10 | done | PR #37 (c23cedb) |
| F4-6 | sandbox for run_command | #11 | done | PR #38 (173f8f4) |

## F5 — Eval and quality

| ID | Delivery | Issue | Status | Closing |
|---|---|---|---|---|
| F5-1 | Golden dataset (65 cases) | #12 | done | PR #39 (c65be26) |
| F5-2 | Auto-eval harness | #13 | done | PR #40 (b8d0c81) |
| F5-3 | Regression gate in CI | #14 | done | PR #41 (652ec4d) |
| F5-4 | Provider benchmark | #15 | done | PR #42 (acd6861) |
| F5-5 | Opt-in telemetry | #16 | done | PR #43 (8099838) |

## F6 — Production

| ID | Delivery | Issue | Status | Closing |
|---|---|---|---|---|
| F6-1 | /metrics Prometheus | #17 | done | PR #44 (f63344a) |
| F6-2 | OTLP/HTTP tracing | #18 | done | PR #45 (4370137) |
| F6-3 | Rate-limit and quota per domain | #19 | done | PR #46 (c4b3605) |
| F6-4 | Completion cache (SQLite) | #20 | done | PR #47 (7d53ca6) |
| F6-5 | Replay | #21 | done | PR #48 (c531101) |
| F6-6 | Health check | #22 | done | PR #49 (75e0a7a) |

## F7 — Ecosystem

| ID | Delivery | Issue | Status | Closing |
|---|---|---|---|---|
| F7-1 | Plugin system | #23 | done | PR #50 (03dc027) |
| F7-2 | Provider SDK | #24 | done | PR #51 (dc28b7e) |
| F7-3 | Tool SDK | #25 | done | PR #52 (e5c8482) |
| F7-4 | Config sharing (push/pull) | #26 | done | PR #53 (8734469) |
| F7-5 | Team features (budget, quota, webhook) | #27 | done | PR #54 (6fc1cc9) |
