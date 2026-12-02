# ADR-0006: durable handoff artifact in the ledger

- Status: accepted
- Date: 2026-10-24
- Issues: #75, #76, #77, #78
- Related decisions: D-02, D-09, D-10, D-11

## Context

Handoff is an in-memory envelope (`src/tools/handoff.ts:32`): only `to` is validated, the payload is free-form and nothing is persisted before the agent swap. A crash between the tool and the receiver loses the context; there is no ack, no id and no dedup. Resume (F-06, F-22) and the blackboard (C4/#58) depend on reliable handoff.

## Decision

Handoff becomes `HandoffArtifactV1`: a versioned artifact with mandatory fields (`task`, `objective`, `decisions`, `constraints`, `next_steps`) and a deterministic `handoff_id = sha256(run|from|to|taskHash|source_step)`, with `taskHash = sha256(task + "|" + objective)`. Changes to `decisions`/`constraints`/`next_steps` do not change the id. The artifact carries `version` (the artifact schema version, distinct from the ledger `schemaVersion`, ADR-0002), `source_step` (the verifier's base, F-26) and `budget_spent` (read from the ledger at handoff time, never a parallel counter). It optionally carries `from_profile?`/`to_profile?` when emitter/receiver use the pool (F-27, ADR-0007).

Written to the append-only ledger as `handoff.created` before the agent swap; lifecycle: `handoff.received`, `handoff.failed`, `handoff.ack_timeout` — mirrored to the audit, sanitized (I-04). Pending entries (`created` without `received`) are resumable, filtered by run and by the current cwd's ledger (`paths.ledger`).

Compaction is lossy by design, with recovery through `source_refs = {ledger_id, seq_start, seq_end}`; ledger entries gain an optional monotonic `seq` (additive; `schemaVersion` stays 1, ADR-0002). Handoff errors use stable codes — `handoff_target_not_found`, `handoff_mismatch`, `handoff_artifact_mismatch` are non-retryable; `handoff_ack_timeout` is retryable — mapped to the fixed taxonomy of D-18, with no new class. No external broker (D-02).

Single-lane CAS (F-26): existing `handoff.created`/`handoff.received` with the same `handoff_id` are returned without duplicating (idempotent). The CAS depends on the ledger's atomic append; the check-then-append critical section is serialized across processes by a file lock (`<ledger>.lock`, exclusive with timeout) — if the lock is held beyond the timeout, the CAS proceeds best-effort. The identity verifier on reception compares exact `run|from|to|taskHash` and tolerates `source_step ± 1` as a tie-break, without re-deriving step from the ledger; divergence → non-retryable `handoff_mismatch` (I-18).

## Consequences

- Gain: guaranteed delivery (I-19), auditable trail (I-04), idempotence via `handoff_id`.
- Cost: handoff requires a valid artifact (`ToolError` with a stable code otherwise); the ledger gains four event kinds and `seq`.
- Invariants affected: I-03 (payload sanitized before writing), I-04, I-18, I-19.

## Rejected alternatives

- In-memory envelope (status quo): loses context on crash; no ack; no dedup.
- External broker (Redis/queue): violates D-02; the append-only ledger provides durability and CAS.
- Lossless compaction: high cost; `source_refs` recovers the source detail.
