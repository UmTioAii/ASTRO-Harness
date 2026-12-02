# Roadmap alpha.6 — provider, model and credential lifecycle

One-line summary: the model card becomes the single source the runtime consults, and every provider, model and credential change gets an explicit, audited boundary; the phase is planning-only until alpha.5 ships.

| Covers | Does not cover |
|---|---|
| Phase order, per-slice status, decisions and delivery constraints for alpha.6 | The implementable detail — it lives in the specs and ADRs |

## 1. Mission

ASTRO's differentiator is governance: cost, quota, approval and audit under control over multi-model, multi-provider. alpha.6 makes the model card the source the runtime actually reads, and closes the lifecycle questions alpha.5 left open — what happens when a provider, model or credential changes while a session is live or after it was removed.

## 2. Status per slice

| Slice | Issue | Status | Owning artifact |
|---|---|---|---|
| OpenRouter preset cards (10 models, data verified 2026-12-01) | #753 | **implemented** — PR #771 parked, CI green, resumes when alpha.5 ships | issue + verified data table |
| Codex OAuth preset cards (7 models + gpt-5.5 deprecated) | #754 | **planned** — data verified 2026-12-01 | issue |
| NVIDIA NIM preset cards (10 models, conflict policy) | #755 | **planned** — data verified 2026-12-01 | issue |
| The eleven broken/missing graph edges (facts govern runtime, snapshot, price origin, served model, removal audit) | #766 | **spec merged**, implementation pending — the issue reopens when the phase starts | `2026-12-01-model-cards-runtime-authority.md` |
| Config application boundary (decision 1 / PL-1) | #668 | **ADR-0039 pending** the compaction decision | draft ADR-0039 |
| Credential export policy (decision 7 / PL-8) | #668 | **merged** — `810f2df4` | `docs/adr/0040-credential-export-policy.md` |
| Broken references and removal (decision 3) | #668 | **resolved** — the OpenCode model, adopted (see §3) | this roadmap §3 |
| Renaming an id (decision 5) | #668 | **resolved** — no auto-migration, typed error with substitute (see §3) | this roadmap §3 |
| Credential pools and rotation (decision 6) | #668 | **deferred by design** — needs cooldown, ordering, attempt limits, non-secret key id in audit and per-account quota first | `docs/alpha.6-provider-lifecycle.md` |

## 3. Decisions resolved

1. **One resolver** — `cardFor(ref)` is the single door for `provider/model`: card fact, then config declaration, then declared fallback, with the origin recorded at every consumer.
2. **Cards govern capabilities** — `tools`/`vision` from the card are the default; `models[].capabilities` narrows or re-opens explicitly, never silently.
3. **One price owner, with origin** — an offer price fills `models[].price` at load, `pricing` overrides (D-10 unchanged), and `priceSource` is recorded.
4. **Snapshot per attempt** — provider, model, endpoint, credential ref and version captured once per attempt; no re-resolution inside an attempt or its retries (D-18 retry matrix unchanged).
5. **Served model surface** — the report, the REPL line and the ledger record the model that served; a model transition is an auditable `previous` → `new` event.
6. **Export policy** — a credential never leaves through a common API, diagnostic or export command; any future export is a separate explicit operation with its own consent, audit and the I-03 floor (ADR-0040).
7. **Broken references (decision 3)** — every session carries an explicit reference: `agent.model` is mandatory in the config and the session resolves it up front (`Registry.require` fails for a missing or inactive model). When an **explicit** reference (`agent.model`, `agents.*.model`, `modelPool`, `--model`, session pick) no longer resolves, the run fails **before the request** with a typed error naming the reference, the cause (provider not declared or inactive, model absent, disabled or retired) and the remediation — a substitution table carries retired IDs (`codex/gpt-5.5 retired on 2026-10-14; use gpt-6.2-sol`). Nothing is silently swapped: the silent `#modelRef` swap in `AgentSession.reload()` dies. `disabled` precedes delete, so the reference stays resolvable by exact key for the typed error; a provider or credential removal is audited naming the reference, never the secret, and confirmed in the REPL like the TUI; a removal mid-session applies at the next step boundary and never rewrites an attempt in flight. If a no-selection path ever exists (OpenCode's rule: pick an available active model of the active provider), it is an explicit decision of that issue — today no such path exists.
8. **Renaming an id (decision 5)** — no auto-migration, like OpenCode: the old id stops resolving and fails with the typed error naming the substitute, the session keeps its own reference until its next boundary, and user config, sessions and history are never rewritten silently (ADR-0028 principle). Retired IDs live in the substitution table until their window closes.

## 4. Decisions open

1. **Config application boundary (decision 1)** — a change applies at the next model call; for model resolution the config is not re-read per turn (a content hash of the feeding files decides), while the `!cmd` path keeps its per-command re-read from #650 (a failed read denies with `config_unreadable`, it never reuses the previous view, and removing `run_command` from `agent.tools` disables the channel immediately); a model switch does not re-summarize — the compaction budget comes from the active model's card, and an oversized request compacts once and retries. Pending: the maintainer's call on reactive vs. proactive compaction on switch.
2. **Credential pools and rotation (decision 6)** — deferred by design; see §2.

## 5. Delivery constraints

- Planning-only until alpha.5 ships: issues, specs, ADRs and verified data — no runtime implementation.
- At most two issues in progress at once; the next pair starts only after both are merged.
- The merge gate in `AGENTS.md` applies to every PR: issue, RED before GREEN (or a stated docs-only reason), two `Review: APPROVE` verdicts recorded in the PR, CI green on the approved commit, then squash merge with the revert instruction registered.
- Every PR targets 200 changed lines; above 400 needs the maintainer's waiver recorded in the issue.
- The ADR coherence audit (#775) runs after alpha.5 closes and before alpha.6 starts, so the translated contracts are true.

## Related

#668 (the lifecycle umbrella) · `docs/alpha.6-provider-lifecycle.md` (the external-review input) · `docs/superpowers/specs/2026-12-01-model-cards-runtime-authority.md` (the eleven-edge design) · `docs/adr/0040-credential-export-policy.md` (merged) · #775 (the ADR audit).
