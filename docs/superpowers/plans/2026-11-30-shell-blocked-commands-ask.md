# Blocked shell commands ask instead of hard-deny — implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** make every host-shell block (rule-deny, `external_directory`, unparsable, hard-block path tokens in the command) a 3-option permission prompt (`allow` once / `deny` once / `always` per-project) in `ask`/`allow-edits`, and make `bypass` a free pass with a visible risk warning, removing `ASTRO_HOST_SHELL_CONFIRM_BYPASS`.

**Architecture:** `evaluateShellPolicy` keeps computing the same outcomes but returns `ask` with a preserved `reason` instead of final `deny`; the executor maps shell hints to `allow` in `bypass` and keeps fail-closed without an approver; path tokens of `run_command` move from the executor's `hardBlockGate` into the tool's `permissionHint`; `always` persists to project `shell.approvals` and saved approvals are evaluated before `shell.rules`. REPL and TUI share `toolPrompt`/`toolChoice`, so the 3-option prompt lands in both.

**Tech Stack:** Bun + strict TypeScript, zero runtime dependencies; tests mirror `src/` in `tests/`; verify with `bun test` and `bun run typecheck`.

**Spec:** `docs/superpowers/specs/2026-11-30-shell-blocked-commands-ask.md` (issue #714 — read both).

## Global Constraints

- Branch `feat/714-blocked-shell-commands-ask`, worktree `.worktrees/feat-714-blocked-shell-commands-ask` from `origin/main`. Per `docs/implementation-guide.md` §3 the agent does NOT run `git`/`gh` for worktree/commits/PR: the human does those on the host; the agent writes files and runs `bun test` / `bun run typecheck`.
- English everywhere in code, comments, UI strings, docs, commits. Commits: `type: summary` ≤72 chars + footer `Refs #714`; RED (`test:`) before GREEN (`feat:`), separate commits.
- `bun test` and `bun run typecheck` green before PR ready. Diff target ≤200 lines, ceiling 400; if exceeded, split into chained PRs (same issue).
- No secrets in tests/logs/diffs (I-03); audit keeps only the 16-hex command hash (D-11). No tool/session mentions in commits.
- New docs enter `docs/INDEX.md` in the same PR; ADR ≤60 lines, doc ≤150 lines.
- `ToolPermissionHint.origin` is a closed union in `src/tools/types.ts:160` — add `"path_hard_blocked"` there.

## Review Focus

1. Compound command with mixed parts: the prompt names the blocked part and `always` saves only that part's prefix, never a prefix covering an unseen part (#650) — tests in `tests/shell-rules.test.ts` / `tests/host-shell.test.ts`.
2. `always` on a `path_hard_blocked` command persists a command prefix (`cat *`), which also covers other paths — the prompt must show the exact pattern via `detail.saves` — test in `tests/shell-approvals.test.ts`.
3. Non-interactive (no approver): a blocked command denies/pends and never runs — `tests/permissions.test.ts`.
4. `bypass` + `!cmd` runs free; audit records mode + hash only — `tests/tui-shell.test.ts`, `tests/shell-audit.test.ts`.
5. Project-layer approval vs global-layer deny: a `deny` from `$ASTRO_HOME` stays final (config merge must carry rule layer; fallback documented in ADR-0038) — `tests/shell-rules.test.ts` + config test.
6. Secret-bearing command output is still redacted before context and audit — `tests/security-f00.test.ts`, `tests/security-zero-secret.test.ts` stay green.

---

### Task 1: Policy core — block becomes ask-with-reason; approvals precedence

**Files:**
- Modify: `src/tools/shell-policy.ts` (`evaluateShellPolicy`, `ShellPolicyResult`)
- Modify: `src/tools/types.ts:153-161` (`origin` union += `"path_hard_blocked"`)
- Test: `tests/shell-rules.test.ts`

**Interfaces:**
- Produces: `ShellPolicyResult` gains `blocked?: true` on rule-deny / external-deny / unparsable results, which now return `decision: "ask"` keeping `origin`, `code`, `message`. Approvals (`effect: "allow"`) are checked per part BEFORE rules: a matching approval wins over a rule `deny` for that part.
- Consumes: `ShellPolicyConfig { rules, approvals, externalDirectory }` (unchanged).

- [ ] Step 1 (RED): add tests asserting `evaluateShellPolicy` returns `{ decision: "ask", blocked: true, code: "shell_rule_denied", origin: "rule" }` for a rule-denied part, same shape for `external_directory` deny and unparsable, and that an `approvals` entry matching the part lifts the deny. Run `bun test tests/shell-rules.test.ts` → FAIL. Commit `test:` (human).
- [ ] Step 2 (GREEN): implement in `shell-policy.ts`; update existing deny-final expectations in the same file. Run `bun test tests/shell-rules.test.ts` → PASS. Commit `feat:`.

### Task 2: Path tokens of `run_command` move into the tool hint

**Files:**
- Modify: `src/tools/run-command.ts` (`runCommandPolicyHint`, `runCommandDetail`)
- Modify: `src/tools/executor.ts:696` (`hardBlockGate` skips `run_command`; stays final for all other tools)
- Test: `tests/hard-block-gate.test.ts`, `tests/host-shell.test.ts`

**Interfaces:**
- Consumes: `pathCandidatesOf({ name: "run_command", input })` from `src/permissions.ts:523` and `classifyPath` to detect hard-block tokens; produces hint `{ decision: "ask", origin: "path_hard_blocked", code: PATH_HARD_BLOCKED }`.
- `runCommandDetail` includes the block reason and keeps the full command (never elided, #474).

- [ ] Step 1 (RED): tests that `runCommandPolicyHint` returns ask/`path_hard_blocked` for `cat .env`, and that `hardBlockGate` no longer fires for `run_command` but still fires for `write_file` on `.env`. Run → FAIL. Commit `test:`.
- [ ] Step 2 (GREEN): implement; `bun test tests/hard-block-gate.test.ts tests/host-shell.test.ts` → PASS. Commit `feat:`.

### Task 3: 3-option shell prompt (REPL + TUI)

**Files:**
- Modify: `src/chat/approvers.ts` (`toolPrompt`, `toolChoice`)
- Test: `tests/chat-approvers.test.ts`, `tests/shell-approvals.test.ts`, `tests/tui-approvals.test.ts`

**Interfaces:**
- `toolPrompt(request)`: when `request.action === "shell"` the choices line is `[a] allow once, [d] deny once, [p] always (project)` plus `, blocked: <code>` when present; file tools keep `[s] once, [a] always, [r] reject, [n] deny`.
- `toolChoice(answer, perCall?, shell?)`: shell mapping `a`/`s`→`"once"`, `d`/`n`→`false`, `p`→`"always"`, anything else→`false` (fail-closed #546); non-shell mapping unchanged.
- Consumes: `ToolPermissionRequest.detail.saves` (#650) to name the persisted prefix.

- [ ] Step 1 (RED): prompt/choice tests for the shell variant incl. `blocked:` reason rendering. Run `bun test tests/chat-approvers.test.ts` → FAIL. Commit `test:`.
- [ ] Step 2 (GREEN): implement; run the three approver test files → PASS. Commit `feat:`.

### Task 4: Bypass free pass; env var removed

**Files:**
- Modify: `src/tools/executor.ts` (in `permissionGate`: `mode === "bypass"` maps shell-class hints `ask`/`deny` to `allow`)
- Modify: `src/tools/run-command.ts` (delete `HOST_SHELL_BYPASS_CONFIRMATION_ENV`, the `host_shell_confirmation_required` branches in `runOnHost` and the `run_tests` host path ~line 1274)
- Modify: `src/tui/shell.ts` (`!cmd` channel follows the mode, no env)
- Test: `tests/host-shell.test.ts`, `tests/tui-shell.test.ts` (drop env usages at :452/:561), `tests/permissions.test.ts`

**Interfaces:**
- `runOnHost` keeps `host_shell_requires_gate` for direct calls; the `ctx.executor.permissionMode` read stays. `execute()` denies a `policy.blocked` command only when `ctx.executor === undefined` (direct call, fail-closed); behind the gate an approved call proceeds.
- `/mode bypass confirm` text + banner name the risk (every command runs on host, no per-command review); consent in `state.json` (#599) unchanged.

- [ ] Step 1 (RED): tests that bypass runs a rule-denied and a path-token-blocked command with no prompt and no env var, that `!cmd` in bypass runs free, and that ask/allow-edits still prompt. Run → FAIL. Commit `test:`.
- [ ] Step 2 (GREEN): implement; run the three files + `bun test` full → PASS; `bun run typecheck` clean. Commit `feat:`.

### Task 5: `always` persists for blocked commands (allow-per-project)

**Files:**
- Modify: `src/tools/run-command.ts` (`rememberApproval`: save the triggering part's prefix also when `policy.blocked` with origin `rule`/`path_hard_blocked` and a single trigger; `unparsable`/`external_directory` still degrade to `once`)
- Test: `tests/shell-approvals.test.ts`, `tests/host-shell.test.ts`

**Interfaces:**
- Consumes: `approvalPattern(part)` and `persistShellApproval(configPath, pattern)` from `src/tools/shell-approvals.ts` (writer unchanged; cap 100, unsafe patterns degrade).
- Produces: `ApprovalSave`; on `ok` the in-memory `shellApprovals` grows (existing line ~882) and Task 1's precedence makes the next identical command run without asking.

- [ ] Step 1 (RED): test that answering `always` to a rule-denied command writes `{ match: "<prefix> *", effect: "allow" }` to the project config and the next call needs no prompt; a path-token-blocked command shows the exact prefix in `detail.saves`. Run → FAIL. Commit `test:`.
- [ ] Step 2 (GREEN): implement; run → PASS. Commit `feat:`.

### Task 6: Audit carries block reason + grant

**Files:**
- Modify: `src/tools/run-command.ts` (`shellDecisionAudit`), `src/tools/executor.ts` (pass hint `code` as `reason` into `permission.decision`)
- Test: `tests/shell-audit.test.ts`

**Interfaces:**
- `host_shell.decision` / `permission.decision` payloads gain `reason` (block code) and `grant` (`once`/`always`); `shell.approval.saved` / `shell.approval.degraded` fire for lifted blocks. Hash-only command (D-11/I-03) unchanged.

- [ ] Step 1 (RED): audit assertions for a lifted block (ask→allow with `reason: "shell_rule_denied"`, `grant: "always"` after `always`). Run → FAIL. Commit `test:`.
- [ ] Step 2 (GREEN): implement; run → PASS. Commit `feat:`.

### Task 7: doctor flags the obsolete env var; README rows

**Files:**
- Modify: `src/doctor.ts` (new check: `ASTRO_HOST_SHELL_CONFIRM_BYPASS` set → obsolete-env finding), `README.md` (modes table: bypass = free pass, no env; remove the env-var row)
- Test: `tests/doctor-cli.test.ts`

- [ ] Step 1 (RED): test that `runChecks`/`renderReport` report the env var as obsolete when set and silent when unset. Run `bun test tests/doctor-cli.test.ts` → FAIL. Commit `test:`.
- [ ] Step 2 (GREEN): implement check + README; run `bun test tests/doctor-cli.test.ts` → PASS. Commit `feat:`.

### Task 8: Docs and ADR-0038 (same PR)

**Files:**
- Create: `docs/adr/0038-blocked-shell-commands-ask.md` (≤60 lines: supersedes deny-final + env-gate clauses of ADR-0034 and the command path-token clause of ADR-0027; records the prefix-not-path risk and the layer fallback)
- Modify: `docs/adr/0034-...md`, `docs/adr/0027-...md` (one-line "superseded by ADR-0038" pointers), `docs/security-threat-matrix.md`, `docs/invariants.md` (I-11), `docs/INDEX.md` (spec + plan + ADR rows), `docs/superpowers/specs/2026-11-21-host-shell.md` (pointer)

- [ ] Step 1: write ADR-0038 and the doc updates. Docs-only: RED not applicable (justified in PR body per implementation-guide §2). Commit `docs:`.

### Task 9: Full verification

- [ ] Run `bun test` (full) → PASS; `bun run typecheck` → clean; `bun run smoke` → PASS.
- [ ] Diff size check ≤400 (target 200); if larger, split chained PRs.
- [ ] PR body: `Closes #714`, TDD section with the RED commits, invariants touched (I-01/I-03/I-11/I-19), checklist; human opens draft PR and runs the double review (A security + B correctness) per `docs/review-checklist.md`.
