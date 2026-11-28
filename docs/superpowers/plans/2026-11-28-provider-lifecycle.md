# Provider, Model and Credential Lifecycle Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement #668 as one governed lifecycle across turn loading, executable references, provider attempts, removal, doctor and interactive served-model reporting.

**Architecture:** Capture an immutable turn runtime before the first asynchronous boundary, then build safe reference and credential-attempt services on that runtime. Reuse the reference inventory in preflight, doctor and guarded removal; collect served identities only after successful primary completions.

**Tech Stack:** Bun, strict TypeScript, existing provider/session/vault/audit/ledger modules, Ink/React only in the existing TUI; no new dependency.

**Spec:** `docs/superpowers/specs/2026-11-27-provider-lifecycle-design.md`

## Global Constraints

- Deliver one branch and one integrated PR for #668; justify the approved cross-cutting size exception if the diff exceeds 400 lines.
- Every behaviour task commits failing tests (`test:`) before its minimal implementation (`feat:`/`fix:`), each with footer `Refs #668`; record every RED command and failure in the PR.
- No secret, secret hash, credential revision, raw unsafe identifier or user prompt enters errors, audit, ledger, reports, diagnostics or telemetry (I-03); no common credential-export API (PL-8).
- Preserve D-18: same-provider retries reuse one attempt; configured fallback is a new logical call; no retry after abort, `auth`, `invalid_request`, `hard_quota` or permission failure (PL-4).
- Add no runtime dependency, ledger schema, live `TurnEvent`, automatic migration, credential pool/rotation policy, filesystem-path policy or Codex auth-file write.
- Documentation, identifiers, comments, UI and errors are English; keep each document within its project limit and index every new document.
- Every Git/GitHub mutation requires its explicit approval. The commands below are not standing authorization. Before any PR: `bun test` and `bun run typecheck` must pass.
- Rebase before implementation and preserve the existing PL-4 characterization and ADR-0019 no-export commits. Re-read rebased files before applying each task, especially the shared provider wizard from #689 and subagent changes from #695.

## Review Focus

- Reload or malformed config around attachment approval: the attempted load must fail closed while an already-captured turn remains immutable; Task 1 pins both cases.
- A stored selection hidden by flag/env/project precedence or ignored by resume: it must stay inert rather than causing a false broken-reference error; Task 2 pins precedence.
- Legacy vault metadata and a shared `credentialRef`: capture must remain comparable without leaking or hashing secrets; Task 3 pins legacy handling and sharing.
- A stream that starts but never completes: it must not add a served identity; Task 7 pins successful-completion collection.
- External rotation between preflight and confirmation, or audit failure after commit: removal must deny stale state and must not roll back a committed mutation; Tasks 5–6 pin both outcomes.

### Task 0: Approve the baseline and rebase

**Files:** `docs/INDEX.md`, the approved spec and this plan only; no production changes.

- [ ] **Step 1: Commit the approved planning documents after Gate A.** Run `git add docs/INDEX.md docs/superpowers/specs/2026-11-27-provider-lifecycle-design.md docs/superpowers/plans/2026-11-28-provider-lifecycle.md && git commit -m "docs: define the provider lifecycle contract" -m "Refs #668"`; expected: one docs-only commit.
- [ ] **Step 2: Rebase after Gate A.** Run `git fetch origin && git rebase origin/main`; resolve only real conflicts by retaining current `main` behaviour plus the lifecycle documents, and confirm the two pre-existing local commits remain in `git log --oneline`.
- [ ] **Step 3: Establish a clean GREEN baseline.** Run `bun install --frozen-lockfile`, `bun test`, `bun run typecheck` and `git diff --check`; expected: all pass and `git status --short` is empty. Any pre-existing failure blocks implementation and is reported rather than fixed under #668.

### Task 1: Freeze the complete turn runtime (PL-1)

**Files:** Modify `src/chat/agent-session.ts`, `src/core/app.ts`, `docs/INDEX.md`; create `docs/adr/0038-provider-model-credential-lifecycle.md`; test `tests/agent-session-reload.test.ts`, `tests/app.test.ts`.

**Interfaces:** Produce `RunRuntime { effective: EffectiveConfig; registry: Registry; audit: Auditor; ledger: Ledger }` and `RunOptions = RunOptionsCommon & ({ runtime: RunRuntime; configPath?: never } | { runtime?: never; configPath: string })`; internal `TurnSnapshot` adds `modelRef`, `config`, `auditPath` and `ledgerPath`. The frozen branch must replace, never supplement, disk loading.

- [ ] **Step 1: Write failing snapshot tests.** Add `test("freezes the snapshot during attachment approval")` and `test("freezes the snapshot during a blocked stream")`: reload model/config/audit/ledger during each deferred operation and assert the current turn retains every old value while the next adopts every new value. Add `test("rejects invalid config at turn entry")`: `expect(fetch).not.toHaveBeenCalled()`, the previous valid session remains inspectable and the attempted turn throws. In `app.test.ts`, add `test("runTask uses an injected runtime")` without a `configPath` and assert no loader call; instrument direct `run`/`resume` for exactly one effective load preserving provider/env/ignore-selection flags.
- [ ] **Step 2: Verify RED.** Run `bun test tests/agent-session-reload.test.ts tests/app.test.ts`; expected: the new cases fail because post-await work reloads or reads mutable session state and invalid initial config is not rejected.
- [ ] **Step 3: Commit RED after Gate A.** `git add tests/agent-session-reload.test.ts tests/app.test.ts && git commit -m "test: pin the atomic turn snapshot" -m "Refs #668"`.
- [ ] **Step 4: Implement the synchronous capture.** Load and validate at `send` entry, construct `TurnSnapshot` before the first `await`, switch session audit/ledger to that snapshot and pass the same objects plus local snapshot values through attachment handling, guards, accounting, `runTask` and `TurnResult`. Make the frozen `RunOptions` branch skip config/store/registry/audit/ledger reconstruction; the disk branch loads once with its existing run/resume flags. Record PL-1–PL-8 in ADR-0038 (maximum 60 lines) and index it without duplicating the spec.
- [ ] **Step 5: Verify GREEN.** Run the two targeted files, then `bun test`, `bun run typecheck` and `git diff --check`; expected: all pass, including existing reload/stream/reasoning tests.
- [ ] **Step 6: Commit GREEN after Gate A.** Stage the implementation plus ADR/index and run `git commit -m "feat: freeze provider configuration at turn entry" -m "Refs #668"`.

### Task 2: Inventory references and fail closed (PL-2)

**Files:** Create `src/providers/references.ts`, `tests/provider-references.test.ts`; modify `src/core/config.ts`, `src/providers/profiles.ts`, `src/core/app.ts`, `src/chat/agent-session.ts`, `docs/providers.md`; test `tests/provider-profiles-merge.test.ts`, `tests/resume-identity.test.ts`, `tests/model-routing.test.ts`, `tests/pool.test.ts`.

**Interfaces:** Produce `readReferenceSources(options): ReferenceSourceSet` for known readable layers, pure synchronous `inventoryReferences(sources): ReferenceInventory`, read-only `ReferenceDescriptor { kind; layer; source; pointer; displayRef; executable; reason? }`, `assertExecutableReferences(input): void`, `safeReferenceDisplay(value): string | undefined`, and `BrokenReferenceError extends ConfigError` with `code: "broken_reference"`, safe fields and `actions = ["restore", "switch", "migrate"]`. Later tasks reuse these, never a fully validated config alone.

- [ ] **Step 1: Write failing reference tests.** Add table-driven `test("fails executable broken references before fetch")` covering every spec descriptor and asserting safe `displayRef`/source plus zero fetch. Add `test("ignores inert stored selection")` for flag/env/project precedence and `resume`, `test("rejects broken ledger identity")`, and `test("reload never substitutes a vanished selected model")` with a typed error and zero fetch on the next turn. Replace orphan-fallback assertions in `provider-profiles-merge.test.ts`; add `test("redacts unsafe broken reference DTOs")` with 32-hex/control-character canaries absent from `message`, fields, `cause` and JSON.
- [ ] **Step 2: Verify RED.** Run `bun test tests/provider-references.test.ts tests/provider-profiles-merge.test.ts tests/resume-identity.test.ts tests/model-routing.test.ts tests/pool.test.ts`; expected: missing exports and current default/fallback behaviour fail the new assertions.
- [ ] **Step 3: Commit RED after Gate A.** Stage only those tests and run `git commit -m "test: require explicit lifecycle references" -m "Refs #668"`.
- [ ] **Step 4: Implement inventory and preflight.** Read raw global/project/store layers before referential validation, keep syntax/schema checks structural, move existence/status checks out of composition and preserve raw selection until precedence is known. Run `assertExecutableReferences` against the Task 1 snapshot before unchecked `Registry.require`, provider construction or any request; classify effective versus inert stale descriptors. Build safe DTOs before messages; suppress values failing the existing identifier/secret checks plus opaque long-hex tokens. Document the typed error and link ADR-0038 from `docs/providers.md`.
- [ ] **Step 5: Verify GREEN.** Run the targeted tests, then `bun test`, `bun run typecheck` and `git diff --check`; expected: all pass with zero requests in every broken-reference case.
- [ ] **Step 6: Commit GREEN after Gate A.** Stage implementation/docs and run `git commit -m "feat: fail closed on broken provider references" -m "Refs #668"`.

### Task 3: Capture attempts and guard credential revisions (PL-3/PL-4)

**Files:** Create `src/providers/attempt.ts`, `tests/provider-attempts.test.ts`; modify `src/core/app.ts`, `src/credential-ref.ts`, `src/vault.ts`, `src/providers/openai-compat.ts`, `src/providers/fallback-provider.ts`, `src/providers/profile-fallback-provider.ts`, `src/providers/codex-oauth.ts`, `src/providers/codex-auth.ts`, `docs/decisions.md`, `docs/providers.md`, `docs/adr/0019-cofre-de-credenciais.md`; test `tests/provider.test.ts`, `tests/fallback-provider.test.ts`, `tests/profile-fallback.test.ts`, `tests/codex-oauth.test.ts`, `tests/codex-auth.test.ts`, `tests/vault.test.ts`, `tests/retry-matrix.test.ts`.

**Interfaces:** Extend `RunRuntime` with `credentialGuard: TurnCredentialGuard`; produce internal `TurnCredentialGuard.capture(input): CapturedCredential`, immutable attempt identity/state, and `CredentialChangedError extends ProviderError` with `code: "credential_changed"` and `errClass: "auth"`. Persisted `VaultCredential` and internal `VaultEntry` gain opaque random `revision`; `VaultPublic` omits both `secret` and `revision`. Provider `create()` factories create one captured adapter per logical destination attempt. Keep captured values private/non-enumerable with redacted JSON projection; no capture DTO is exposed by diagnostics.

- [ ] **Step 1: Write failing attempt tests.** Add `test("same-provider retries reuse their attempt")` with adapter-internal and outer C6 subcases: change env/vault during backoff and assert repeated endpoint/credential. Add `test("later logical calls reject credential changes")`: changed revision throws before fetch and a new turn accepts the new pair. Add `test("Codex cannot change account within a turn")` for file/account/refresh-claim divergence, `test("profile fallback retains only its sticky route")` for A4 route continuity with fresh adapter capture, and `test("credential captures redact serialization")` for shared refs/legacy entries/canaries. Keep existing `invalid_request`, cancellation and first-token fallback characterizations.
- [ ] **Step 2: Verify RED and preserve PL-4 evidence.** Run `bun test tests/provider-attempts.test.ts tests/provider.test.ts tests/fallback-provider.test.ts tests/profile-fallback.test.ts tests/codex-oauth.test.ts tests/codex-auth.test.ts tests/vault.test.ts tests/retry-matrix.test.ts`; expected: new recapture/revision/Codex cases fail while existing retry-policy tests remain green.
- [ ] **Step 3: Commit RED after Gate A.** Stage only the changed tests and run `git commit -m "test: pin atomic provider attempts" -m "Refs #668"`.
- [ ] **Step 4: Implement attempt ownership.** Create one guard per `RunRuntime`, keyed by frozen `credentialRef` plus quota domain; compare env/Codex values only in private turn memory, generate vault revisions with `randomUUID` on create/rotate, and use a legacy marker until first rotation. Resolve factories from the frozen runtime and guard every credential-consuming leaf; recreate adapter chains per logical call without adding a retry layer, retain only the sticky profile/route ID, and invalidate adapter/Codex credential caches between calls. Make C6 capture each destination once before its existing retry loop; preserve cancellation and stop fallback after the first emitted token. Keep Codex auth read-only, allow at most its existing single refresh, verify refreshed account claims before request, and never retry `auth`. Update D-18 wording, provider docs and ADR-0019 metadata without adding hash/export behaviour.
- [ ] **Step 5: Verify GREEN.** Run all Step 2 files, then `bun test`, `bun run typecheck` and `git diff --check`; expected: all pass and PL-4 results are unchanged.
- [ ] **Step 6: Commit GREEN after Gate A.** Stage implementation/docs and run `git commit -m "feat: snapshot endpoint and credential per attempt" -m "Refs #668"`.

### Task 4: Surface stale references in doctor (PL-6)

**Files:** Modify `src/doctor.ts`, `src/providers/references.ts`, `docs/doctor.md`; test `tests/doctor.test.ts`, `tests/doctor-cli.test.ts`.

**Interfaces:** `collectFacts` synchronously consumes `readReferenceSources` plus pure `inventoryReferences`, never transactional removal preflight; `runChecks` emits stable `provider.references`. Executable stale refs use `level: "fail"` (public `status: "error"`, alias `level: "fail"`, exit 1); inert stale refs use `warn` and do not change the exit code. No vault/env value reader.

- [ ] **Step 1: Write failing doctor tests.** Add `test("doctor reports safe stale references")` for readable global/project/store IDs and sources, and `test("doctor preserves partial and unreadable inventory")` so malformed/unavailable layers retain existing errors and never count as empty. Assert fail/error/exit-1 for executable refs, warn without exit change for inert refs, suppressed opaque IDs and exact canary absence from text and `doctor/v1` JSON.
- [ ] **Step 2: Verify RED.** Run `bun test tests/doctor.test.ts tests/doctor-cli.test.ts`; expected: no broken-reference finding exists and the new assertions fail.
- [ ] **Step 3: Commit RED after Gate A.** `git add tests/doctor.test.ts tests/doctor-cli.test.ts && git commit -m "test: diagnose stale provider references" -m "Refs #668"`.
- [ ] **Step 4: Implement the offline check.** Reuse safe descriptors from Task 2, inspect only known config/store sources, preserve partial/unavailable state explicitly and pass the completed check through `sanitizeCheck`; document `level`, public `status`/alias and exit-code behaviour in `docs/doctor.md` without exposing values.
- [ ] **Step 5: Verify GREEN.** Run both doctor files, then `bun test`, `bun run typecheck` and `git diff --check`; expected: all pass and existing online/offline checks are unchanged.
- [ ] **Step 6: Commit GREEN after Gate A.** Stage implementation/docs and run `git commit -m "feat: report broken references in doctor" -m "Refs #668"`.

### Task 5: Make add/import rollback compare-and-delete (PL-5 rollback)

**Files:** Modify `src/tui/vault-secret.ts`, `src/vault.ts`, `docs/adr/0019-cofre-de-credenciais.md`; test `tests/tui-vault-secret.test.ts`, `tests/vault-crud.test.ts`, `tests/vault-lock.test.ts`.

**Interfaces:** Keep `SecretHandlers.saveSecret(...): string` and `discardSecret(ref): void` stable; privately associate each returned ref with its transaction-created ID/revision plus previous active ID/revision. Add an atomic vault rollback primitive consuming that exact state and Task 3 revisions.

- [ ] **Step 1: Write failing rollback tests.** Add `test("discardSecret preserves preexisting and externally changed credentials")`: arbitrary refs are ignored and rotation/activation raises a typed conflict without deleting/reactivating credentials. Add `test("discardSecret is conditional and idempotent")`: only the exact unchanged transaction credential is removed and repeated discard has no effect; verify locks and exact canary absence.
- [ ] **Step 2: Verify RED.** Run `bun test tests/tui-vault-secret.test.ts tests/vault-crud.test.ts tests/vault-lock.test.ts`; expected: the pre-existing credential case demonstrates the current unconditional deletion and revision cases fail.
- [ ] **Step 3: Commit RED after Gate A.** Stage only those tests and run `git commit -m "test: scope vault rollback to created revisions" -m "Refs #668"`.
- [ ] **Step 4: Implement conditional rollback.** Track only credentials returned by the current handler's `create`; under the vault lock compare both created and previous-active ID/revision/state before deleting/restoring in one mutation, surface typed conflict/I/O failures instead of a broad silent catch, forget the transaction after its first completed discard, and ignore unknown refs. Update ADR-0019 without backups, hashes or secret persistence.
- [ ] **Step 5: Verify GREEN.** Run the three targeted files, then `bun test`, `bun run typecheck` and `git diff --check`; expected: all pass and existing wizard/vault-import behaviour remains intact.
- [ ] **Step 6: Commit GREEN after Gate A.** Stage implementation/docs and run `git commit -m "fix: preserve preexisting credentials during rollback" -m "Refs #668"`.

### Task 6: Guard confirmed provider and credential removal (PL-5)

**Files:** Create `src/providers/removal.ts`, `tests/provider-removal.test.ts`; modify `src/providers/profile-manager.ts`, `src/providers/profiles.ts`, `src/vault.ts`, `src/chat/agent-session.ts`, `src/chat/repl.ts`, `src/tui/provider-screen.tsx`, `docs/providers.md`; test `tests/provider-profile-manager.test.ts`, `tests/provider-repl.test.ts`, `tests/tui-provider-screen.test.tsx`, `tests/vault-crud.test.ts`.

**Interfaces:** Produce `preflightRemoval(input): RemovalPreflight`, `denyRemoval(preflight, reason, context): "denied"` and synchronous `commitRemoval(preflight, context): "removed" | "denied" | "failed" | "committed_audit_incomplete"`; preflight carries safe blockers and random non-secret `operationId`. Context supplies `AgentSession.isTurnActive(): boolean`, known account locks, inventory sources, target-store lock and auditor; the busy check and commit are synchronous. Interactive confirmation happens between preflight and commit; blockers/cancellation call `denyRemoval`. `ProfileManager.rollbackAddedProfile(id)` remains a separate internal add-compensation path.

- [ ] **Step 1: Write failing removal tests.** Add `test("removal revalidates after confirmation")` for a new turn/reference/rotation and revealed layers, plus `test("removal audits denial and committed outcomes")` for blockers/cancellation, unreadable locks, intent failure, ordered outcomes and `committed_audit_incomplete` without retry/rollback. Add TUI/REPL confirmation cases, shared-credential blockers, expected-revision vault deletion, add-failure compensation without interactive audit, UI reload after `committed_audit_incomplete`, and exact UI/audit canary absence.
- [ ] **Step 2: Verify RED.** Run `bun test tests/provider-removal.test.ts tests/provider-profile-manager.test.ts tests/provider-repl.test.ts tests/tui-provider-screen.test.tsx tests/vault-crud.test.ts`; expected: direct unguarded removal and missing outcome/revalidation behaviour fail the new cases.
- [ ] **Step 3: Commit RED after Gate A.** Stage only those tests and run `git commit -m "test: guard destructive provider lifecycle operations" -m "Refs #668"`.
- [ ] **Step 4: Implement the removal transaction.** Simulate post-removal composition with the strict inventory (never doctor's partial mode), forbid identity-revealing layer changes and deletion cascades, then after confirmation synchronously recheck activity/references under the participating target lock. Use `denyRemoval` for initial blockers and cancellation; append `.denied` without intent on revalidation denial, or `.requested` before atomic mutation and `.failed`/`.completed` afterwards; use best-effort failure audit and the distinct committed/audit-incomplete result. Route only explicit interactive deletion through this service; keep exact-ID add compensation separate, reload UI state after committed/audit-incomplete results, and document both boundaries.
- [ ] **Step 5: Verify GREEN.** Run all Step 2 files, then `bun test`, `bun run typecheck` and `git diff --check`; expected: all pass, including the rebased shared-wizard tests.
- [ ] **Step 6: Commit GREEN after Gate A.** Stage implementation/docs and run `git commit -m "feat: confirm and audit guarded lifecycle removal" -m "Refs #668"`.

### Task 7: Report models that actually served primary completions (PL-7)

**Files:** Modify `src/core/session.ts`, `src/core/app.ts`, `src/chat/agent-session.ts`, `src/chat/repl.ts`, `src/tui/turn.ts`, `src/tui/log.ts`, `src/tui/log-screen.tsx`, `docs/providers.md`; create `tests/served-models.test.ts`; test `tests/handoff-session.test.ts`, `tests/app.test.ts`, `tests/chat-agent-session.test.ts`, `tests/provider-repl.test.ts`, `tests/tui-run.test.ts`, `tests/tui-log.test.ts`, `tests/tui-log-screen.test.tsx`.

**Interfaces:** Add required `servedModels: string[]` to both session-loop results, `RunReport` and `TurnResult`; keep `RunReport.model` and `TurnResult.model` as the requested base model. Reuse Task 2 safe display validation plus a frozen safe catalog derived from `RunRuntime.registry`; thread that catalog through the turn/view context so collection and rendering never consult a reloaded registry. Do not change ledger or live-event schemas.

- [ ] **Step 1: Write failing served-model tests.** Add `test("collects ordered primary served identities")` for direct/routed/fallback calls and A→B→A yielding A,B; add `test("failed and auxiliary completions are excluded")` for incomplete streams, compaction/judge and `spawn_agent`. Add `test("served model surfaces preserve requested model and suppress unsafe identities")` for REPL short/multi summaries, TUI `/log` order, frozen-catalog validation after a reload and exact canary absence in results/renderers.
- [ ] **Step 2: Verify RED.** Run `bun test tests/served-models.test.ts tests/handoff-session.test.ts tests/app.test.ts tests/chat-agent-session.test.ts tests/provider-repl.test.ts tests/tui-run.test.ts tests/tui-log.test.ts tests/tui-log-screen.test.tsx`; expected: missing properties/rendering and auxiliary-boundary assertions fail.
- [ ] **Step 3: Commit RED after Gate A.** Stage only those tests and run `git commit -m "test: expose served models per turn" -m "Refs #668"`.
- [ ] **Step 4: Implement successful-completion collection.** Append the effective safe identity only after each primary response completes in each loop, using an ordered set local to that run; propagate it explicitly through every result projection and render requested versus served identities in REPL/TUI. Document the additive surface and exclusions without changing persistence.
- [ ] **Step 5: Verify GREEN.** Run all Step 2 files, then `bun test`, `bun run typecheck` and `git diff --check`; expected: all pass, including handoff, subagent and reasoning tests.
- [ ] **Step 6: Commit GREEN after Gate A.** Stage implementation/docs and run `git commit -m "feat: expose served model identities per turn" -m "Refs #668"`.

### Task 8: Verify, review and close the integrated PR

**Files:** Review the complete `origin/main...HEAD` diff, approved spec, ADR-0038, `docs/decisions.md`, `docs/providers.md`, `docs/doctor.md`, `docs/adr/0019-cofre-de-credenciais.md` and `docs/INDEX.md`; no scope expansion.

- [ ] **Step 1: Audit spec coverage and repository hygiene.** Map every PL-1–PL-8 acceptance row to its RED/GREEN commits; confirm PL-4 remained characterized and PL-8 added no export path. Run `git diff --check origin/main...HEAD`, `git diff --stat origin/main...HEAD` and `git status --short`; expected: clean whitespace/worktree and an explicit integrated-PR size exception if over 400 changed lines.
- [ ] **Step 2: Run final local verification.** Run `bun test` and `bun run typecheck`; expected: both pass on the exact final HEAD. Record all RED/GREEN commands and results for the PR template.
- [ ] **Step 3: Publish only after Gate A.** Present the exact English branch push/PR title and template body for approval, including `Closes #668`, invariants, TDD evidence and the size rationale: one approved cross-cutting contract, explicit maintainer rejection of sequential PRs, and isolated internal commits. Push and open one draft PR; do not create another lifecycle PR.
- [ ] **Step 4: Require complete CI.** Verify `test` on Linux and Windows plus `secrets`, `eval`, `coverage` and `audit` are green; only then mark ready after approval. Any failure is diagnosed and fixed with its own RED/GREEN evidence when behavioural.
- [ ] **Step 5: Obtain two fresh reviews.** In parallel, give security and correctness reviewers only the final diff, issue, spec and `docs/review-checklist.md`. Show the exact English formal verdicts for Gate A before posting; blocking findings require file:line plus a concrete scenario, and each fix receives a fresh delta review of only its new commit.
- [ ] **Step 6: Squash and verify after Gate A.** With CI and both `Review: APPROVE` verdicts present, present the exact English squash title/body for approval, squash-merge once, then use `gh api` to verify and report PR URL, database ID, `MERGED`/`CLOSED` state and #668 closure. Start #606 only after this PR is closed.
