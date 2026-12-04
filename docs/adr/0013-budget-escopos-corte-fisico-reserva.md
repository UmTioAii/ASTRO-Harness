# ADR-0013: budget with scopes, warning, physical cut and chain reservation

- Status: superseded by ADR-0023
- Date: 2026-10-28
- Issue: #120
- Related decisions: D-10, D-15, D-20, ADR-0007, ADR-0011

## Context

I-17 requires a physical cost cut; quota (`src/quota.ts`, per `quotaDomain`) and project budget (`src/team.ts`) already exist. What is missing is the budget layer (B1–B10) that unifies scopes, warns, decides on exhaustion and reserves the cost of the fallback chain — without a second counter.

## Decision

**Config (B1, D-CFG1).** `budget {scope: day|month|project|use-as-you-go, limitUsd, warnAt: 0.8, onExceed: "ask", hardCeilingUsd}`, each field with non-discard validation.

**Scopes without a second counter.** Spend is always derived from the ledger. `day`/`month`/`project` use UTC windows (`project` = current month, aligned with `team.projectBudgetUsd`); quota (`quotaDomain`) and team remain their own enforcement. Beyond those, `team.sessionBudgetUsd` (spend of the current run) and `team.weekBudgetUsd` (current ISO week) provide session and week windows (#552, only in the `control` preset), also derived from the ledger via `assertBudgetWindows`. `project` crosses `team.projectBudgetUsd` and the lower wins; per-domain quota does not enter the global budget (global spend ≠ domain spend) and `day` has no USD limit in quota (daily quota is in tokens). Use-as-you-go (`limitUsd: null`) records and displays, never blocks (B2); missing price displays "n/a", never zero (B6); subscription reading comes with health/C6 (B7).

**Warning and exhaustion (B3, B4).** Warning at `warnAt` and at exhaustion; in the CLI the prompt offers four options — continue at the same effort, lower effort (half the remaining steps, at least one), raise the absolute limit (D-30, with extra confirmation for the ceiling) and stop — and the choice becomes `budget.exceeded_choice`; chat/TUI continue with three (continue, lower effort, stop). `onExceed: "stop"` stops without asking. Without a TTY, `ask` never blocks: it writes a checkpoint (L5, ADR-0014), stops and records `budget_exceeded_non_interactive`.

**Physical cut (B10, I-17).** `hardCeilingUsd` reached → stop regardless of `onExceed` and record `budget.ceiling_hit`. With unknown price and a configured ceiling, the run stops with `unknown_price` (it cannot be proven to be below the ceiling).

**Chain reservation (B9).** Before each call, `budget.reserved` = Σ maximum cost of the primary + declared fallbacks; after, `budget.released` with `actual_cost`. The reservation matches by `run` + `agent` (FIFO; ADR-0037) and includes profile fallbacks; a reservation larger than the limit/ceiling stops before the call. On `--resume`, `reserved` without `released` counts as real cost (crash recovery). Without a price in the chain the reservation is 0 and the ceiling decides via `unknown_price`.

**Q-01 (L2).** P4 review: `run.maxTurns` was removed and with it the `unlimited_without_ceiling` requirement; the work ceiling is `agent.maxSteps` and the cost ceiling is `budget` (`hardCeilingUsd` or `limitUsd`).

**Ledger.** This ADR owns the `budget` kind: `reserved`, `released`, `exceeded_choice`, `ceiling_hit`, `budget_exceeded_non_interactive` (schema in #122).

## Consequences

- Gain: auditable physical cut with a single cost layer over quota/team.
- Cost: S-15 (#132) implements; config gains the `budget` section; REPL display lands in T1/T2.
- Invariants affected: I-17 (owner of the cut), I-19 (checkpoint before stopping), I-03 (sanitized events).

## Alternatives discarded

- Second budget counter: would duplicate quota.ts/team.ts with two truths.
- Token-quota-only cut: does not cover absolute cost nor chain reservation.
- Blocking `ask` without TTY: hangs non-interactive mode (golden §11.15).
