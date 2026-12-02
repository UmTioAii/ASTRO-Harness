# ADR-0011: model choice with hard filter, ranking and a reproducible snapshot

- Status: accepted
- Date: 2026-10-28
- Issue: #120
- Related decisions: D-10, D-15, ADR-0007, ADR-0008, ADR-0009

## Context

ADR-0008 gave the orchestrator the choice tools (`list_model_candidates`/`spawn_agent`) and amended I-06: a runtime choice must be filtered, ranked, recorded and reproducible. The pool and profiles are ADR-0007's; the owner of the candidate pipeline (M1–M8) was missing.

## Decision

**Hard filter (M2).** A candidate is excluded if: unsupported tool, insufficient context for the estimated input, `requires` unsatisfied (`CAPACITY_TAGS`), status not `active`, quota unavailable in the `quotaDomain`, account not free (ADR-0009) or in cooldown, budget does not cover the chain reservation (B9, ADR-0013). `need` validates against `ROLE_TAGS` (`invalid_need`).

**Ranking (M6, M7, Q-07).** Fitness decides within the filter; cost only breaks ties. 1-based ordinal: `default_rank` uses rank 1 of the snapshot (S-09, #126); replaces ADR-0008's informal "rank 0" wording. Refined escalation lands in v2 (M5).

**Snapshot and recording (A1).** `list_model_candidates` returns candidates + `snapshot_id` (TTL 5 min, invalidated by health/cooldown changes); `spawn_agent` records the choice in the ledger — including `default_rank` — and rejects a model outside the snapshot (`invalid_model_choice`, `candidate_set_changed`).

**Replay (M4, M8).** `--resume` reads the choice recorded in the `agent` event tree; nothing is recomputed (I-06). Identity is the composed `provider/id` (S-06, #123): `nvidia/x` and `openrouter/x` are distinct models; only the exact pair is a duplicate.

**Implementation (S-09, #126).** `src/model-choice.ts` implements the filter/ranking/snapshot and `resolveModelChoice`; cost/reservation B9 comes from `src/model-cost.ts` and cooldown from `src/provider/health-state.ts` (fed by real failures/successes). The `list_model_candidates` tool is registered in the run. Snapshot TTL 5 min + grace for `candidate_set_changed`; the choice (`default_rank`, explicit rank or `no_candidates`) is passed as `reason` to `agent.created` (≤200 chars) by spawn (#128).

## Consequences

- Gain: auditable, reproducible runtime choice; the same rules apply to spawn — a handoff to a declared agent keeps the model chosen by the config (ADR-0007 intact).
- Cost: S-09 (#126) implements the pipeline; the snapshot requires invalidation on health/cooldown.
- Invariants affected: I-06 (amendment recorded in ADR-0008; here is the mechanism), I-07 (composed identity is the placement unit).

## Rejected alternatives

- Cost as the primary criterion: violates Q-07 — fitness decides, cost breaks ties.
- LLM choosing outside the snapshot: violates A3/ADR-0008.
- Recomputing choices on replay: breaks I-06 and the recorded tree (M4).
