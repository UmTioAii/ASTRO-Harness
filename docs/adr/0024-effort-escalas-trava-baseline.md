# ADR-0024: effort — two scales, jump lock and baseline

- Status: accepted
- Date: 2026-11-05
- Issue: #378
- Related decisions: ADR-0012, ADR-0023, I-01, I-03, I-17

## Context

ADR-0012 fixes `lvl` 0–4 and the per-provider map; the v3.0 plan asked for a display scale, per-model maxima (3/4/5), a jump lock, an immutable baseline and subagent inheritance. This slice implements the 0..4 scale (N=5 stays future), the lock and the inheritance; reasoning text stays out of the ledger (I-03) and the model still does not choose its own effort (I-01). This ADR amends E4 of ADR-0012 (automatic jump); thinking/forbidden/`param.stripped` remain.

## Decision

**Two scales.** Display uses `low|medium|high|max|ultra`; the API/ledger uses `lvl` 0..4. Map: low=0, medium=1, high=2, max=3, ultra=4. `models[].call.effort` declares only `param` and `map` (0..4); `call.effort.max` and `ultra+` (N=5) wait for a future slice. The resolved profile also carries `levels`, the intersection of the model's `efforts` with the mapped keys, so a selection above the model's ceiling is clamped instead of sent (a card may supply the default profile). The TUI shows only the available labels.

**Baseline.** `sessionBaseline` = effort approved at session start (`/effort`, `ASTRO_EFFORT` or the config default); immutable for the session; `usage` records the initial `lvl` and every `effort.jump` repeats the baseline. The parent inherits the baseline; it does not set the subagent's.

**Jump lock.** `effort.auto` (default `false`) enables automatic escalation on the loop-guard's no-progress signal (L6); when off, the run never climbs on its own. `effort.autoJumpMax` (default 1, max 2): maximum delta per decision; `effort.maxCumulativeJump` (default 3, range 0..4): cumulative ceiling above the `sessionBaseline`. A jump above the `lvl` 4 ceiling, `autoJumpMax` or the cumulative cap is denied and falls through to the normal no-progress pause; the denial marks the segment, so the same segment does not try again (no tight loop). Descending stays free and human approval (D-25) still applies to whatever is not automatic, never a tool model-facing channel.

**Subagent.** The subagent inherits the parent's `effort.*` but keeps its own lock and caps: baseline, current and cumulative are per agent (key run+agent), and one agent's jump never changes another's level. There is no jump approval in this slice: when the jump is denied, the no-progress decider decides whether to continue or stop.

**Billing.** Budget is still checked before every call (I-17); the jump itself reserves no new cost. The ledger `effort.jump` records `{from,to,delta,baseline,cumulative,allowed,reason,segment}` per run+agent, without prompt (I-03); `segment` is only the loop-guard hash. Audit follows with the run's events (`loop.no_progress`) and `usage` with `lvl`/`effort`/`thinking` (ADR-0012).

**Limits.** Effort never swaps model/provider/credential (I-08/ADR-0009); thinking/forbidden stay in ADR-0012. The model never gets a channel to choose `lvl` (I-01).

## Consequences

- Gain: predictable scale, auditable jumps and cost controlled before the call.
- Cost: `effort.auto`/`autoJumpMax`/`maxCumulativeJump` in the config; `effort.jump` in the ledger; the TUI shows labels.
- Invariants affected: I-01 (the model does not choose), I-03 (reasoning does not persist), I-17 (billing before the jump).

## Rejected alternatives

- One scale only (labels in the ledger): mixes UI and contract; the ledger keeps `lvl`.
- Free jump: ignores cost and the anti-staircase rule.
- The model choosing effort: violates I-01.
- Baseline recalculated per turn: loses the session/replay reference.
