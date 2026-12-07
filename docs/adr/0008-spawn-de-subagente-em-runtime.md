# ADR-0008: runtime subagent spawn with caps, lifecycle and `agent` kind

- Status: accepted
- Date: 2026-10-28
- Issue: #119
- Related decisions: D-07, D-10, ADR-0006, ADR-0007, ADR-0009

## Context

Today "the LLM never creates an agent at runtime" (`src/agent-manager.ts:15`): only config-declared agents exist. That blocks dynamic delegation by `need` (C4a, #128). Changing this rule must not open an allowlist bypass (I-01), a scope larger than the parent's (I-02), a p2p channel (I-18) or an irreproducible placement (I-06).

## Decision

**Tools (A1).** The LLM gets exactly two, both under the allowlist like any tool (I-01): `list_model_candidates({need, requires?})` returns the ranked candidate snapshot from the pool; `spawn_agent({need, task, model?, reason?, tools?, maxSteps?, snapshot_id?})` (`maxTurns` remains accepted as an obsolete alias of `maxSteps`) returns `{agent_id, model, profile, status: "active"}`, with the profile derived from the model via the pool (ADR-0007), fixed at spawn. Codes: `invalid_need` (need outside the declared vocabulary), `invalid_model_choice` (model outside the snapshot, or attempt to pass provider/credentialRef/profile outside the pool/call parameters — A3), `invalid_request` (invalid scope/cap, e.g. a subagent trying to spawn), `candidate_set_changed` (snapshot diverges from the current pool), `no_candidates` (empty snapshot), `spawn_limit_exceeded` (cap of A2), `spawn_unavailable` (tool called on the single/chat path), `account_locked` (account already taken), `default_rank` (without `model`, rank 1 of the snapshot is the recorded choice). Ranking and snapshot are ADR-0011 (#120).

**Caps (A2, Q-02; ADR-0037).** `agents.maxActive` is the cap of live agents in the run (parent included) and the explicit concurrency request; the default is 2. The per-run spawn cap is `spawn.maxActive` (#552, only in the `control` preset), clamped at the fixed ceiling of 8 (`DEFAULT_MAX_SPAWNS_PER_RUN`); when absent, the default is 8. The account is shared up to `spawn.maxConcurrent` (default 2; `agents.maxActive` wins when declared) and the model asks for a number in `spawn_agent.concurrency`, truncated at the cap and reported in the result. The old validation `max_active_exceeds_accounts` (which required `maxActive <= declared accounts` at load) was removed: one account can serve several executions. The execution cap is counted per account, the same unit as the lock and `astro locks`.

**Model choice (A3).** The LLM only chooses within the snapshot returned by `list_model_candidates`; it never sets provider, `credentialRef`, a profile outside the pool or call parameters.

**Lifecycle and `agent` kind (A5, PS-5).** The ledger gains the `agent` kind (additive, D-10): `event` (`created`|`destroyed`|`identity`), `agent_id`, `parent_agent_id`, `session_id`, `need`, `model`, `provider`, `credentialRef`, `profile`, `reason` (on destroy, the cause: loop without tool call, `max_rounds`, orchestrator (S-10, #127) or `crash_recovered` from ADR-0009). Destroy order: ledger `agent.destroyed` → audit `agent.destroyed` (the `AgentManager` pattern) → release lock — the `agent.destroyed` write itself (ADR-0009), no second mechanism → stop calls → persist history (PS-2).

**Inheritance and communication (A10, A8/A9).** A subagent does NOT inherit the parent's profile; it inherits caps: `tools?` ⊆ parent's allowlist, `maxSteps?` and budget never larger than the parent's (I-02). It receives a `HandoffArtifactV1` (ADR-0006) with the task + `AGENTS.md`, never orchestrator messages nor session history (A9); communication only via orchestrator handoff (I-18), no p2p channel. ADR-0036 amends this clause for the opt-in child bus: it is bounded, direct-addressed and copies every message to the parent, so it stays orchestrator-mediated. A9 applies to **any** agent, declared or spawned (#551): on an agent's first visit the session history is dropped and the receiver gets only its own system prompt + the artifact; on a return visit, it gets the agent's own saved state.

**Serial by default; opt-in parallel (A11, Q-12).** The default remains one subagent at a time; `spawn.parallel: true` enables fan-out of `task` (a `tasks` list). `agents.maxActive` (default 2) caps live agents in the run, parent included: fan-out uses `maxActive - live locks`, and a single `task` (`agent`/`prompt`) consumes the same slot only with `spawn.parallel: true`; without the flag, the pre-#499 serial path is not blocked by a slot. With `spawn.parallel: true` and `maxActive=1`, the parent already occupies the slot and every `task` call is refused (fail-closed). `agents.maxActive: 1` also refuses a serial `task`, because the waiting parent holds the account's only execution; the default 2 preserves the serial path. Jobs on the same account share up to the per-provider limit of ADR-0037 (default two) instead of serializing on the A4 lock; the group uses the lock's account at job start and a fallback (A7) may move the account during execution, so the final authority is always the lock, which refuses collisions above the limit. A fallback/profile move changes the agent's account atomically and gated, so there are never two locks on the same account at once. A child's failure or abort does not cancel its siblings; results come out in input order. Tests cover `maxActive=2` (parent + one child) and 3 (two children). The default entryAgent remains `planner` (Q-03).

**Amendments.** I-01 extends to runtime-born agents: the subagent's effective declaration (tools, caps, budget, sandbox) derives from `spawn_agent` and is always ⊆ the parent's; nothing outside it is accessible. I-06 extends reproducibility to runtime: `snapshot_id` + the choice recorded in the ledger reproduce the placement; `candidate_set_changed` detects divergence (composition with ADR-0011, #120). For runtime-born subagents this decision replaces ADR-0007's "the LLM never chooses a model at runtime" clause, which still holds for config-declared agents; the auditability required there is preserved by `snapshot_id` + the choice recorded in the ledger (I-06).

**Implementation (S-11, #128; A11, #452).** `src/spawn.ts` registers the child, acquires the account (A4), fixes model/profile/tools/caps and returns `{agent_id, model, profile, status:"active"}`; the handoff runs the child serially. `maxSpawnsPerRun` fixed at 8, `maxActive` declared or default 2, tools ⊆ parent, `maxSteps` ≤ parent, communication only with the parent (A8), a child does not spawn a grandchild and children are cleaned up at run end (A5). The child receives task + `AGENTS.md` in the system prompt, without the orchestrator's history (A9). On the single/chat path the tool answers `spawn_unavailable` before acquiring an account. The v2 fan-out (`src/fan-out.ts`) runs `task.tasks` with the `maxActive` cap, shares the account up to the ADR-0037 limit and keeps ledger/audit ordered per child; cross-account child providers are scoped to the `childRun` (fallback/move never touch the parent), budget reservation goes into the child and `resume` resumes only the parent run — no pending child is re-executed. A `task` child also gets neither `spawn_agent` (no grandchild) nor the parent's interactive `budgetDecide`: without a decider, the limit/cap stops and records the non-interactive decision.

## Consequences

- Gain: auditable dynamic delegation, with caps, no scope bypass and reproducible.
- Cost: S-11 (#128) implements the tools; `loadConfig` validates accounts; `AgentManager` extends the lifecycle with the `agent` kind.
- Invariants affected: I-01 and I-06 amended (above); I-02 kept via inherited caps; I-18 untouched.

## Amendment (#696/#703): background subagent runtime

Tasks 2–3 of #680 add `src/subagents/runtime.ts` and `coordinator.ts`, a process-local runtime for the new `subagent` tool (spec `docs/superpowers/specs/2026-11-25-subagents-design.md` §4/§5). They extend this ADR's runtime clause for background delegation only:

- Each open parent epoch holds one root slot, even idle; each non-settled generation holds another. The atomic process-local check-and-reserve covers both the root cap (`agents.maxActive`, parent included) and the per-run spawn cap (`spawn.maxActive` clamped); the precheck refusal is `spawn_limit_exceeded`. Parent IDs are unique while open: duplicates fail `invalid_request` before reservation and reopen only after close cleanup removes the ID.
- Admission returns `running` only after the reservation, the child/observer registration and the recheck of closing; any failure or closing before start rolls back every reservation and never starts the worker. A continuation during provisional admission is refused `child_settling` without queueing or reserving.
- A child runs serial turns in one generation with at most one queued follow-up. Pause, cancel or close drops that prompt and marks the sole outcome `queuedFollowUpDropped`; a settled generation retains an immutable resume snapshot, consumed only by a successful next start.
- Foreground deadlines include admission and start. Timeout is classified and never auto-wakes, ordinary cancellation is non-error, explicit waits are independently cancellable, and settlement releases the active generation slot exactly once. Worker failure exposes only `child_failed` with the fixed `child generation failed` message, never raw exception text.
- The tool stays unregistered; legacy `task`/fan-out, `spawn.parallel` and lock behavior are unchanged. The generation factory, cross-process account lease and inbox land in Tasks 4–7 of the plan.

## Amendment (#805): composition — the tool registers behind a live parent epoch

Task 10 of #680 activates the runtime built in the amendments above:

- One `SubagentRuntime` per CLI/TUI process, no globals (`createSubagentProcessRuntime`, `src/subagents/execution.ts`); every chat session opens its own parent epoch on it (`AgentSession`), and close is ordered session (epoch) → runtime. `agents.maxActive` caps open epochs plus live generations per project (default 2).
- `subagent` joins `DEFAULT_AGENT_TOOLS` (D-07) but the instance is registered in `runTask` only when a parent epoch handle is present; without one the name is filtered from the requested allowlist and the executor denies it fail-closed (I-01). `agent.tools: ["subagent"]` activates explicitly with the same sequencing.
- Children never inherit `subagent`: it is stripped from every child-derived allowlist (task delegate, named agents, spawn), so no grandchild exists. Legacy `task`/fan-out behavior is unchanged.

## Amendment (#836): the legacy `task` delegate runs on the same runtime

Task 11 of #680 wires only the legacy `task` `delegate` onto the composed runtime (`createTaskRuntimeAdapter`, `src/tools/task.ts`), and only when a live parent epoch handle exists; without one the inline delegate above is unchanged. Each delegation is one foreground create (`background: false`), so the coordinator preclaims local delivery (`wait-claimed` → `delivered`): the legacy path never creates an automatic wake. The adapter keeps the legacy `<run>.task.<uuid>` `task.session_id` space, the serial/`spawn.parallel` fan-out policy, per-run accounting (`executionRunID` ledger stamps) and the L3 rebuild through `taskDeps.delegate`; `resume`, the artifact lookup, L1/L2/L3 and the 32-handle registry are untouched, and built-in agents (`general`/`explore`) are refused as `task` targets (spec §3). A2/A11 slot and account accounting stays in the tool (`runFanOut` deps); the runtime adds its own root/spawn reservations on top, fail-closed.

## Rejected alternatives

- Keep "the LLM never creates an agent at runtime": blocks C4a (#128) and the effort-escalation track.
- Spawn inheriting the parent's profile: contradicts A10 and ADR-0007's per-fallback.
- P2p channel between subagents: escapes the orchestrator; violates I-18.
- Parallelism without opt-in and without a per-account cost baseline: the default stays serial; v2 requires `spawn.parallel: true` (A11, #452).
