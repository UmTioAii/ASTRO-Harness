# ADR-0010: session repository per session_id with a subdirectory per agent_id

- Status: accepted
- Date: 2026-10-28
- Issue: #120
- Related decisions: D-11, D-12, ADR-0006, ADR-0008, ADR-0009

## Context

T1 (#62) persists the REPL conversation in a flat JSON `.astro/sessions/<ts>.json`. The REPL is the scope, but the same base must accommodate subagents (ADR-0008) and the T4 migration to SQLite (#65). There is also the D-12 collision: the repo decision defines "single-agent session with a step loop" and the planning track uses "D-12" for the swap ladder.

## Decision

**Layout (PS-1, PS-3).** The store lives at `.astro/sessions/<session_id>/<agent_id>/`: `messages.jsonl` (sanitized history, PS-2) and `checkpoint.json` (L5, ADR-0014), both with a versioned schema. T1 delivers the single-agent subdirectory (`planner`, Q-03); the per-`agent_id` subdirectory prepares multi-agent at no extra cost. T4 migrates JSON→SQLite (`bun:sqlite`) preserving the logical layout.

**Functional artifact, not source of truth.** The session file is a local functional artifact, sanitized on write (I-03); D-11 (only `taskHash`) still holds for audit/ledger. The agent tree, placement and choices do NOT live in the store: the ledger is the source (`agent` events, M4/#131); a broken tree → `replay_incomplete`, never a silent partial resume.

**Q-13 and the D-12 collision.** The repo's D-12 stands: the session is a deterministic single-agent loop. The track's swap ladder maps to the handoff chain (ADR-0006, F-23..F-26): swapping agents is a handoff to another declared agent, with CAS and a ledger record — never a mutation of the running loop. The T1 REPL stays single-agent. Identity swap (credential, provider, model) is not this ADR's ladder: it remains with ADR-0009 and the F-19 gate (S-12, #129).

## Consequences

- Gain: T1/T4 unblocked with a single data model; the D-12 collision resolved without breaking determinism.
- Cost: T1 moves from flat `<ts>.json` to the per-`session_id` layout; resume depends on an intact ledger.
- Invariants affected: I-03 (sanitize on write), I-19 (deterministic resume via the ledger, not the store).
- T4 transition (completed in #366): the runtime writes only to SQLite — the v1 JSON is import/export-only and the REPL and TUI no longer write `.astro/sessions/*.json`. `SessionApi.list()`/`load()` reconcile only changed JSON files, keeping metadata in cache, not messages. `save()` preserves the given name on rename when the snapshot does not carry it (the runtime snapshot has no `name`), and `save()` plus session rename without a JSON copy mark SQLite as authoritative; when the JSON already has the requested name, the rename creates no new override, so later autosaves are reconciled. Deletes purge the legacy JSON copy (plaintext) and leave tombstones (the session does not come back on the next open); unlink failure is warned and the purge retried on the next delete; `save` refuses a tombstoned id and `create` is the explicit recreation; invalid or unreadable copies remain because their `id` cannot be verified. Duplicate JSON IDs collapse to the session with the most recent `startedAt` (tie: lexical path); removing the newest copy externally makes the next-newest copy prevail. UI and rename identify the session by `id`. The REPL (`/sessions delete <n|id>`) and the TUI picker (`d`) call `SessionApi.delete` with confirmation and refuse the current session and a resumed origin (#366); resume keeps a new id, so autosave does not rewrite the origin, but the live conversation's `resumedFrom`/`lineage` still point at it — the refusal avoids leaving an orphaned origin in the lineage.

## Session hooks (#367)

The runtime exposes two optional observers, with no consumer in this slice: `onMessage({sessionId, message, at})` fires once per recorded `user`/`assistant` message, and `onToolResult({sessionId, toolCallId, name, result, at})` once per tool result. The hooks are synchronous and fire at the end of the `send` turn, in store order; compaction and resume emit nothing. Payloads are sanitized at the source (I-03; `redactSecrets` on all text, no `images`) and the tool result is capped at 16,384 characters; the store keeps the full content. An observer error never aborts the turn, and no hook fires after abort/close (I-19). The contract lives in `src/chat/hooks.ts`.

## Rejected alternatives

- Keep flat `<ts>.json`: no room for ADR-0008's multi-agent; timestamp name collisions.
- In-place swap ladder in the loop: breaks the auditable determinism and replay (M4).
- Store as the source of the agent tree: would duplicate the ledger (D-10) with two truths.
