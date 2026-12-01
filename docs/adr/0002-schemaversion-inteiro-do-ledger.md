# ADR-0002: integer schemaVersion for the ledger

- Status: accepted
- Date: 2026-10-24
- Issue: #73
- Related decisions: D-10

## Context

The JSONL ledger is the source for resume (#F-06, F-22) and idempotency (F-03). The format gains fields over Layer 0; without versioning, a reader cannot tell an old entry from a new one. The CLI config already has a semver `version` (`src/config.ts`), but it versions a config file, not persisted data.

## Decision

The ledger carries a monotonic integer `schemaVersion` starting at 1 (`LEDGER_SCHEMA_VERSION`), written automatically on every entry; semver stays only in the config. An incompatible format change bumps the integer; an entry without `schemaVersion` is read as version 0.

## Consequences

- Gain: deterministic resume and migration; a reader detects a future version it does not know.
- Cost: every reader validates the field before consuming the file.
- Invariants affected: I-04 (traceable ledger), I-19 (execution state as checkpoint).

## Rejected alternatives

- Semver in the ledger: persisted data has no API; the point is detecting incompatibility, not advertising compatibility.
- One file per version: multiplies files and complicates resuming a run.
