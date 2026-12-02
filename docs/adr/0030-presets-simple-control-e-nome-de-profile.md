# ADR-0030: Simple/Control presets and the `profile` vs `preset` boundary

- Status: accepted; turn/preset clauses partially superseded by ADR-0033 (#594)
- Date: 2026-11-20
- Issue: #478
- Related decisions: D-07, D-24, D-28, D-31, ADR-0007, ADR-0014, ADR-0029

## Context

`profile` and `preset` named different things with no recorded boundary: ADR-0007 uses `profile` for the declarative per-agent model pool, and `preset` entered in #515 for the config's shape without its own ADR. Without that boundary, "perfil" is also read as the provider profile (D-21) and as the call profile (ADR-0012), and the work limit was unified: `run.maxTurns` was removed and `agent.maxSteps` became the only limit (#545).

## Decision

`preset` is the config's shape: `simple` or `control` (`src/core/config.ts`). `simple` caps the work limit at 500 steps per task (#515) and refuses `agent.maxSteps` or `agents.<name>.maxSteps` above that, keeping smaller values coming from another layer; `control` exposes `agent.maxSteps`, `agents.<name>.maxSteps`, `agents.maxActive`, `spawn.maxActive`, `team.sessionBudgetUsd` and `team.weekBudgetUsd` (#552). The default is `control` (`DEFAULT_PRESET`); without `agent.maxSteps`, both presets start at 500 (`BASELINE_MAX_STEPS`). An unknown `preset` fails, it does not fall back to the default.

`profile` is the `modelPool` entry (ADR-0007): it chooses the model, the required `capabilities` and the `fallback` per agent. One-line rule: **`profile` chooses the model; `preset` chooses the config's shape.**

Defaults and the owner of each knob. The preset only decides the work limit and the `control`-exclusive knobs; everything else has its own owner (D-24, I-17):

| Setting | `simple` | `control` |
|---|---|---|
| `agent.maxSteps` | cap 500 (#515) | declared; 500 when omitted |
| `permissions.mode` | `ask` (default, outside the preset) | `ask` (default, outside the preset) |
| turn limit | does not exist | does not exist |
| `budget` | absent = no layer | absent = no layer |

The preset does not alter the tools surface (D-07) or the agent's permission profile (D-28): it decides only limits.

A turn is not a limit: `run.maxTurns` does not exist (#545, ADR-0014); a turn is the interaction unit of the UI and of `/usage`, and work is limited by `agent.maxSteps`.

In `/config`, `simple` makes the control knobs read-only (`agent.maxSteps`, `team.sessionBudgetUsd` and `team.weekBudgetUsd`): saving is refused with the instruction to use `"preset": "control"` (`src/core/config-edit.ts`, D-31). The global step cap still applies and the project only narrows it (ADR-0029). `team.sessionBudgetUsd` and `team.weekBudgetUsd` declared in any layer require `control`: with `simple`, the merged value fails at load. A global `agent.maxSteps` above 500 also fails in `simple`; the project re-asserts a value up to 500 or uses `control`. `permissions.mode` stays editable in both presets.

## Consequences

- Gain: one name per concept and one owner per knob; the project narrows the cap but does not widen the global policy (ADR-0029).
- Cost: `simple` cannot raise the cap; above 500 it requires `control` in the project and the cap declared in the global layer, because the project only narrows (ADR-0029).
- Vocabulary follow-up, no code change: `docs/providers.md` and `docs/config-parity.md` call the provider-store entry "perfil" (D-21) and ADR-0012 calls the model's effort/thinking "call profile". They are concepts distinct from the pool's `profile`; the names stay, the distinction is now this one.
- Invariants affected: none. The preset only decides the step cap; it does not touch the allowlist (I-01), path confinement (I-11), cost (I-17), mode/approval (D-24) or the agent's permission profile (D-28).

## Rejected alternatives

- A `mode` knob separate from `preset`: two names for the same choice and ambiguous precedence.
- `preset` with a turn limit: a turn is not a work budget (#545); reintroduces the removed ambiguity.
- `permissions.mode` varying by preset: the mode is the user's risk decision (D-24, D-28), not a preset shortcut.
- Preset inferred from the config's shape: silent; explicit fails early on an invalid value.
