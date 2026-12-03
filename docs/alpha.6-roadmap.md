# Roadmap alpha.6 — provider, model and credential lifecycle

One-line summary: the model card becomes the single source the runtime consults, and every provider, model and credential change gets an explicit, audited boundary; the lifecycle half is already on `main`, and the card half is planned.

| Covers | Does not cover |
|---|---|
| Phase order, per-slice status, decisions and delivery constraints for alpha.6 | The implementable detail — it lives in the specs and ADRs |

## 1. Mission

ASTRO's differentiator is governance: cost, quota, approval and audit under control over multi-model, multi-provider. alpha.6 makes the model card the source the runtime actually reads and keeps the lifecycle boundaries that #668 shipped honest: what happens when a provider, model or credential changes while a session is live or after it was removed.

## 2. Status per slice

| Slice | Issue | Status | Depends on | Owning artifact |
|---|---|---|---|---|
| Lifecycle PL-1..PL-8 (turn boundary, typed references, attempt snapshot, retry matrix, removal, doctor, served model, export) | #668 | **implemented** — ADR-0041 + spec + plan + code (`f9dae5a`, #783) | — | `0041-provider-model-credential-lifecycle.md`, `2026-11-27-provider-lifecycle-design.md` |
| Credential export policy (PL-8) | #668 | **merged** — ADR-0040 (`810f2df4`) | — | `0040-credential-export-policy.md` |
| OpenRouter preset cards (10 models, data verified 2026-12-01) | #753 | **ready** — code complete in PR #771 (open draft, parked, CI green); resumes when alpha.5 ships | — | issue |
| Codex OAuth preset cards (7 models + gpt-5.5 deprecated) | #754 | **planned** — data verified 2026-12-01 | — | issue |
| NVIDIA NIM preset cards (10 models, conflict policy) | #755 | **planned** — data verified 2026-12-01 | — | issue |
| The eleven graph edges — the card-governance half: fact provenance, one resolver, capabilities, effort map, price origin, retry knobs | #766 | **spec merged**, implementation pending; the lifecycle half shipped in #783 | #753/#754/#755 for card content | `2026-12-01-model-cards-runtime-authority.md` |
| Credential pools and rotation (decision 6) | #668 | **deferred by design** — ADR-0041's own scope excludes them | — | ADR-0041 scope |

## 3. Decisions resolved

1. **Snapshot and boundary (PL-1/PL-3)** — one `send`/`run`/`resume` freezes its effective config; a valid reload applies at the next turn and never rewrites an active attempt; each logical call captures provider/model/endpoint/credential atomically and a credential change inside the turn fails with `CredentialChangedError` (`src/providers/attempt.ts`).
2. **Broken references (PL-2)** — a missing or inactive executable reference fails closed before the request with a typed restore/switch/migrate error; no silent substitution (`src/providers/references.ts`).
3. **Removal (PL-5)** — removal is denied for live references; a permitted interactive removal is confirmed and audits `<kind>.remove.requested/.denied/.failed/.completed` without material (`src/providers/removal.ts`).
4. **Served model (PL-7)** — the ledger records what served; safe identities that served primary completions form an additive, ordered, duplicate-free list.
5. **Export policy (PL-8)** — ADR-0040: no common API or diagnostic exports credential material; any future export is a separate explicit operation with its own consent, audit and the I-03 floor.
6. **Rename (decision 5)** — no auto-migration: the old id stops resolving and fails with the typed error naming the substitute, and the session keeps its own reference until its next turn. User config is never rewritten silently (ADR-0028's scope; this roadmap extends the same principle to sessions and history).
7. **The card half of #766** — the spec's D1–D8 (fact provenance, one resolver, capabilities ownership, effort validation, price origin, snapshot, retry knobs, served-model surface); the slices already covered by #783 (snapshot, served model, removal) are marked there.

## 4. Decisions open

1. **Content-hash check for model resolution** — today's per-turn cost is the `TurnSnapshot` capture (`src/chat/agent-session.ts:311-318`, called at `:902`); the proposal is a hash of the feeding files to skip the re-capture, still to validate. The `!cmd` shell gate keeps its per-command re-read from #650 either way (`src/tui/shell.ts:156,171-172,188-195`): a failed read denies with `config_unreadable`, never reusing the previous view, and removing `run_command` from `agent.tools` disables the channel immediately.
2. **The card-governance slices of #766** — provenance, one resolver, capabilities, effort map, price origin, retry knobs; they land with the cards.
3. **Credential pools and rotation (decision 6)** — deferred by design; see §2.

## 5. Delivery constraints

- Planning-only until alpha.5 ships: issues, specs, ADRs and verified data — no runtime implementation.
- At most two issues in progress at once; the next pair starts only after both are merged.
- The merge gate in `AGENTS.md` applies to every PR: issue, RED before GREEN (or a stated docs-only reason), two `Review: APPROVE` verdicts recorded in the PR, CI green on the approved commit, then squash merge with the revert instruction registered.
- Every PR targets 200 changed lines; above 400 needs the maintainer's waiver recorded in the issue.
- The ADR coherence audit (#775) runs after alpha.5 closes and before alpha.6 starts, so the translated contracts are true.

## Related

#668 (the lifecycle — implemented in #783) · `docs/alpha.6-provider-lifecycle.md` (the external-review input) · `docs/superpowers/specs/2026-12-01-model-cards-runtime-authority.md` (the eleven-edge design) · `docs/adr/0040-credential-export-policy.md` (merged) · `docs/adr/0041-provider-model-credential-lifecycle.md` (accepted) · #775 (the ADR audit).
