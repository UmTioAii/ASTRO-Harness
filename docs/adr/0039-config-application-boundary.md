# ADR-0039: config application boundary

Status: Proposed · Date: 2026-12-02 · Issue: #668 · Related: ADR-0029 (layers), D-31 (config parity), ADR-0040 (I-03 floor)

## Context

`runTask` re-reads and re-validates the effective config on every turn (`src/core/app.ts:658`), and `AgentSession.reload()` swaps the session model silently when the active ref stops resolving (`src/chat/agent-session.ts:494`). Two model picks happen without an explicit selection today — the effective model falls to the first active model of the active provider (`src/providers/profiles.ts:1024-1031`) and a provider switch re-picks the same way (`src/chat/agent-session.ts:587-597`) — and neither is recorded. The comparable harness documents a stricter shape: a request in flight keeps the settings it started with, a model switch applies from the next model call on, and compaction budgets derive from each model's own window with a single retry.

## Decision

1. A config change applies at the **next model call**. No request or attempt in flight is rewritten: provider, model, endpoint and credential version are captured once per attempt (#766, `ProviderSnapshot`).
2. Today's rule is the per-turn re-read; the **content-hash check** of the feeding files is a proposal to validate, not a behavior to promise. The `!cmd` shell gate keeps its per-command re-read from #650 either way — a failed read denies with `config_unreadable`, never reusing the previous view.
3. A model switch does **not** re-summarize. The compaction budget comes from the active model's card; an oversized request compacts once and retries, and a second rejection is an error, never a silent trim.
4. Every model pick without an explicit selection — the effective-model fallback and the provider-switch re-pick — is **recorded**, so a store update or a switch that changes the pick is visible in the audit instead of silently moving cost, data destination and billed account.
5. A reload failure keeps the last valid config and is audited; a session's selection never rewrites the user's config (D-31).

## Consequences

- Cost, destination and billed account cannot change mid-attempt or through an unrecorded pick.
- The silent swap in `reload()` and the silent fallback become typed errors or recorded events.
- The per-turn cost disappears only when the hash proposal is validated.

## Alternatives discarded

- Apply a change mid-attempt: breaks cost/destination determinism.
- Re-summarize on every model switch: wasteful, and the reference harness shows it unnecessary.
- Keep the per-turn re-read forever: pays validation each turn and hides staleness.