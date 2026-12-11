# ADR-0023: billing v4 — null, blockAll, scopes and cache

- Status: accepted — **not yet implemented**: the code still follows ADR-0013 (`BudgetScope` day|month|project|use-as-you-go, ledger schema 3). Implementation is not yet scheduled; #368 was the ADR-authoring issue (closed 2026-11-05, docs-only). See `docs/adr-audit-alpha5.md` F1.
- Date: 2026-11-05
- Issue: #368
- Related decisions: D-10, D-15, D-20, ADR-0002, ADR-0013, ADR-0014, #372

## Context

ADR-0013 fixes `day|month|project|use-as-you-go`; `project` is the current month aligned to `team.projectBudgetUsd`, `null` is only valid in `use-as-you-go` and `0` blocks everything without a name of its own. The v4 plan needs explicit `null` in any scope, `blockAll`, `weekly`, `perSession` and `perAgent`, with spend always derived from the ledger and no second counter.

## Decision

**Config.** `budget {scope, limitUsd, warnAt: 0.8, onExceed: "ask", hardCeilingUsd?, blockAll?, allowDowngrade?}`. `limitUsd: null` in any scope = no ceiling. `0` is invalid (`use null for no limit, or blockAll: true`). `blockAll: true` requires `limitUsd: null`, wins over the other fields and rejects `hardCeilingUsd` (`block_all_with_ceiling`). `allowDowngrade` defaults to `false`.

**Scopes.** One active `scope` per budget (current shape; simultaneous limits wait for v5): `day`/`month` in UTC; `weekly` starts Monday 00:00 UTC; `project` is the cwd's ledger, no reset; `perSession` is the chat session; `perAgent` is the agent and resets on swap; `use-as-you-go` is a legacy alias of `limitUsd: null` (warning in v4, removal in v5); `total` postponed.

**Ledger and session_id.** `LEDGER_SCHEMA_VERSION` 3→4 adds `session_id` to `usage` and `budget`. `session_id` is the chat session id (`AgentSession.id`); a one-shot run writes `null`. Pre-v4 entries have `session_id: null` and do not count toward `perSession`; a resumed session's window starts at the upgrade, with a warning.

**Project and team.** `project` no longer uses `team.projectBudgetUsd`; `team.projectBudgetUsd` stays monthly and becomes `team.monthlyBudgetUsd` (alias with warning in v4, removal in v5). `astro config migrate` rewrites the old `project` to `month` + `monthlyBudgetUsd` to preserve behavior; anyone wanting the cwd's ledger adopts `project` afterwards. `0` migrates to `blockAll: true`; `use-as-you-go` migrates to `project` + `limitUsd: null`.

**Enforcement.** Check before the call with `input + max_output`; reconcile in the ledger after the response; discrepancy >20% generates a note. A subagent inherits `min(parent.effective, child.declared)`. `outstandingReservations` counts without a session filter (B9, crash recovery). Query cache = last `seq` of the ledger; a stale read invalidates and re-queries. Raising the ceiling at runtime is #372 (D-30), additive to this ADR.

**Version.** The config uses semver `version` (not the integer `schemaVersion`); migration/deprecation is ADR-0028's job, one major at a time.

## Consequences

- Gain: explicit semantics for absent/exhausted, session/agent/week scopes and a single counter (the ledger).
- Cost: config v4 + ledger 3→4 (`session_id`); `AgentSession`/`runTask` pass `sessionId`; migration of `project`/`0`/`use-as-you-go`.
- Invariants affected: I-17 (physical cut), I-19 (checkpoint/stop), I-03 (sanitized events).

## Rejected alternatives

- Keep `0` as block-all: ambiguous with a zero budget; `blockAll` names the intent.
- `blockAll` as a scope: mixes control with window; a separate boolean.
- `perSession` = run: a run is an internal cycle; the chat session spans runs.
- `project` = month/team: confuses the cwd's lifetime with the team's monthly budget.
- A second counter: would duplicate quota/team with two truths.
- Integer `config.schemaVersion`: the config already uses semver; the ledger keeps the integer.
