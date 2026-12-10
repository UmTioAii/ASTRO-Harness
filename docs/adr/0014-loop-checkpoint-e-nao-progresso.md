# ADR-0014: segment loop with checkpoint and no-progress guard

- Status: accepted
- Date: 2026-10-28
- Issue: #120, #450
- Related decisions: D-12, ADR-0010, ADR-0013

## Context

`maxSteps` exists (`src/session.ts`); F-06 (S-10) gives cancellation and F-22 (S-14) deterministic resume. What is missing is the segment loop with presets, checkpoint and no-progress guard (L1–L7) for long runs under budget.

## Decision

**Presets (L1).** Config `run {checkpointAt: 0.8, noProgressSegments: 3, judge: "off"}`; the work limit is `agent.maxSteps`, counted in steps per task/agent. `run.maxTurns` was removed (P4): a turn is a unit of interaction, not of limit.

**Step (L3).** A step = one model call + the tool calls it requests; a completion without tool calls ends the loop, unless the judge (L4) returns `continue` — then the run goes one more step, bounded by `maxSteps` and the physical ceiling (B10).

**Checkpoint (L5).** At 80% of the step limit OR of the budget scope spend (D-27), it writes a sanitized `{summary, changed files, next step}` (I-03) to the ADR-0010 store (PS-2). Hitting the limit stops in a safe state (I-19, via S-10); resuming the run from the ledger is deterministic replay with `astro resume <run> --task <...>`; resuming from the checkpoint is `astro continue <run> [--task] [--agent]` (new run, D-27), with the config limits (S-14). Raising the budget at runtime with approval was delivered in D-30 (#372/#388): `budget.raised` in the ledger, the physical ceiling requires `CONFIRMAR`; without a TTY or with `onExceed: stop` the safe stop continues. B4 decides after the overflow: `continue_same`/`lower_effort`/`stop` in chat/TUI and additionally `raise` (D-30) in the CLI. The no-progress prompt (`onNoProgress`) is the runtime "continue" point.

**Multi-agent scope (L5/L6).** In the multi-agent loop each active agent writes its own checkpoint, once, at the fraction of its own limit (agent steps) or of the scope spend, after the step's tools; no-progress is counted per agent, including in the step that does handoff. Writing is best-effort: an I/O/encoding failure becomes an audit `loop.checkpoint_error` with `{step, code}` (no path nor content) and the run continues — it does not burn the handoff already received. The `task` child receives the same `config.run` and the parent's decider. An agent/run name with `_` or `.` becomes a reversible path segment (`x_` + base64url); a name that cannot become a segment (separator, `..`, control/format or >120 chars) is refused at config load.

**No-progress (L6).** Signals per segment: hash of the paths touched by the tools + number of tool failures (a failing test becomes a tool error). History size is not in the hash because it grows every step and would mask the loop. 3 segments without change → pause and ask.

**Judge (L4, #450).** `run.judge` accepts `off` (default), `on` and `auto`. Before declaring success, the judge receives only the goal and the assistant's last output (limited, redacted and with `<`/`>` escaped, I-03) and returns `{"verdict":"done|continue|stop","reason":"..."}` through a single call to the existing provider (`purpose: "cheap"`, no tools). `on` judges every completion; `auto` only on a signal: first completion, checkpoint written, resumed no-progress or a previous `continue` — never every step. `done` follows success; `continue` injects the redacted reason and returns to the loop, bounded by `maxSteps` and the physical ceiling (B10), not by `noProgressSegments`; with no step available, it stops at `judge_continue_exhausted` (I-19). `stop` stops at a safe point (`judge_stop`, I-19). No retry: malformed output or a provider error return to the normal path, and budget, quota or team limit exhausted does not make the extra call; the judge's usage goes to the ledger and a physical-ceiling crossing ends in `budget_exceeded` with `budget.ceiling_hit` (B10/I-17). The audit records `judge.verdict {step, verdict, reasonHash}`, `judge.failed {reason}` and `judge.skipped {reason}`, never prompt nor output (I-03/I-04); `reasonHash` covers the same sanitized reason the loop receives. Multi-agent does not implement the stage and audits `judge.skipped {reason: "unsupported"}`; the `task` child inherits `run.judge`. An empty completion (blank output, no tool calls) is checked before the judge: one inline retry of the same request (`turn.empty_retry {step}`) and, still empty, the run stops with `judge.skipped {step, reason: "empty_completion"}` and `run.stopped {reason: "empty_completion"}` — never `completed` (#909).

**Physical stops (L7).** The loop stops on: completion, physical ceiling (`ceiling_hit`, ADR-0013) or no-progress — it never runs without a physical stop (golden §11.8).

## Consequences

- Gain: supervised long runs, with safe and resumable state; no infinite loop without a cut.
- Cost: S-18 (#135) implements; REPL/TUI presentation lands in T1/T2. With `judge` different from `off`, one extra call per judged completion, audited only by the reason hash (#450).
- Invariants affected: I-19 (safe and resumable state), I-03 (sanitized checkpoint).

## Alternatives discarded

- No checkpoint: long work lost on limit exhaustion.
- Judge `on` by default: extra cost and non-determinism — v2.
- Stopping only at `maxSteps`: leaves the loop without a cut when there is no progress.
