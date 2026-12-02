# ADR-0009: exclusive account per active agent, ledger lock, crash recovery and the swap rule

- Status: accepted; A4 superseded by ADR-0037
- Date: 2026-10-27
- Issue: #118
- Related decisions: D-10, D-14, D-20

## Context

The placement unit is `(provider, model, credential)` and quota aggregates per account/org (I-07): two active agents on the same credential compete for the same limit and make consumption unpredictable. A process crash would leave the agent "active" forever, with the credential held hostage. Every identity swap requires human approval (I-08), but the declared fallback (F-31, #86) needs a rule for when the swap may be automatic.

## Decision

**Accounts (A4, Q-04).** Each active agent (orchestrator included) holds a credential exclusively; no credential serves two agents at once. A Codex session does not serve two agents — exclusive like NIM accounts.

**Ledger lock (PS-5).** The lock is the pair of ledger events of the `agent` kind (from #122): `created` on acquire, `destroyed` on release, linked by `agent_id`/`session_id`. The `created` event records the owning `pid`. A credential is taken if there is an `agent.created` without the matching `agent.destroyed`. No separate lock file: the append-only ledger (D-10) is the single source of truth. The lock does not touch quota (`src/quota.ts` unchanged): a lock is use exclusivity; consumption stays aggregated per `quotaDomain` (D-20, I-07).

**Acquisition (A4).** The exclusivity check and the `created` append run under the ledger file lock, fail-closed: without the lock, acquisition fails (`ledger_lock_timeout`) instead of running without exclusivity. An orphan lock of a dead PID is removed; one of a live process is respected.

**Run end (A4).** Any non-success exit (provider error, `MaxRoundsError`, cancellation, budget, denied swap) releases the account in the same run with a stable `reason` (`max_rounds`, `cancelled`, `budget_exceeded`, `swap_denied`, error class). The run stays resumable: `planResume` uses the last agent in the tree when there is no active agent.

**Crash recovery (A4).** Every run starts by releasing locks whose owning `pid` is proven dead. On `--resume` (F-22; S-07, #124), that run's orphans become `destroyed` with `reason: "crash_recovered"`; if the owner is still alive, resume fails `account_locked` instead of taking down a running run. A hard crash without `run_state` is also recoverable (implicit state `interrupted`).

**Swap rule (A6, A7, Q-11).** Rule (a) chosen: the F-19 approval gate (#129, S-12) is a prerequisite of automatic swap. Until then, the fallback declared in `modelPool.fallback` (F-31) only swaps with human approval at runtime (I-08); the traversed chain is exactly the declared one (S-13, #130), within the equivalence class (I-22). Triggers (A6): error-class retries exhausted (D-14) on the current account, or a class mapped to swap; the destination (A7) requires a free account under the same A4 exclusivity. Transition note: the existing F-31 chain (`src/provider/profile-fallback-provider.ts`) currently swaps without a gate; it is non-compliant with this rule until S-13 (#130) applies it.

**Swap in the profile chain (S-13, #130).** `ProfileFallbackProvider` applies A7 before each destination: `moveAgentLock` validates the destination account, writes `agent.identity` with the reason and audits `agent.lock.moved`; an occupied destination is skipped with `profile.fallback_skipped` and does not enter `fallbacks[]`. The approval (S-12 gate) comes before the swap; the primary's credential does not travel with the chain. The profile/provider that served stays sticky on the run while the agent holds the account; each profile's C6 follows the same account rule.

**Operating a stuck account (#527).** `astro locks` lists the lock rebuilt from the ledger (run, agent, account, pid, alive/dead, age); `astro locks release <run>` writes `destroyed` with `reason: "manual_release"` using the `pid`/`seq` guard **of the observed snapshot** — if the lock was re-acquired in the interval, the release is refused instead of taking down a live owner — and requires `--force` when the owning `pid` is alive, in which case it audits `manual_release_forced`. Every refusal (live owner, changed lock, missing `seq` or ambiguous run/no account) emits `agent.lock.release_denied` with the reason, no secret values. Releasing does not kill the owning process: it is an escape hatch for a stuck run, not a way to steal an account in use.

ADR-0008 (S-02a, #119) references A4; ownership of the subject is this ADR. Implementation: S-07 (#124) for the lock, S-12 (#129) for the gate, S-13 (#130) for the chain.

## Consequences

- Gain: auditable exclusivity in a single source of truth; deterministic crash recovery; no silent swap.
- Cost: `--resume` gains an orphan sweep; S-07 (#124) implements acquire/release; the existing F-31 chain stays non-compliant until S-12 (#129) + S-13 (#130).
- Invariants affected: I-07 (placement and quota per account), I-08 (every swap approved), I-22 (substitution only within the declared class).

## Rejected alternatives

- Rule (b), config approval suffices for automatic swap: would dispense with the runtime gate for chain swaps (ad hoc swaps would remain in S-12); rejected by the track default (Q-11 = (a)).
- Separate lock file per credential: a second source of truth; does not survive a crash without manual cleanup.
- Lock consuming/releasing quota: mixes exclusivity with consumption; `src/quota.ts` stays untouched.
- Codex session shared between two agents (Q-04): breaks A4 exclusivity and per-account quota aggregation.
