# Blocked shell commands ask instead of hard-deny (#714)

Objective: turn every host-shell block into a 3-option permission prompt in `ask`/`allow-edits`, and make `bypass` a free pass with a visible risk warning — no command the LLM needs is silently refused.

| Covers | Does not cover |
|---|---|
| `run_command` / `run_tests` / `!cmd` on the host: rule-deny, `external_directory`, unparsable scanner, hard-block path tokens inside the command; the 3-option prompt; per-project persistence; bypass semantics; audit; ADR-0038 | File tools (hard-block stays immutable, ADR-0027), Docker transport, `run_tests` filter confinement, URL/network rules, file-tool prompts |

- Status: draft for review, 2026-11-30; issue #714; implementation requires an approved plan (TDD, RED first).
- References: ADR-0034 (amended), ADR-0027 (amended), ADR-0038 (new); I-01/I-03/I-11/I-19; D-11; #474, #599, #650.

## 1. Mode matrix (host shell)

| Mode | Rule `allow` | Blocked command (rule-deny / external / unparsable / path token) | Other commands |
|---|---|---|---|
| `bypass` | run, no prompt | **run, no prompt** — being in the mode is the approval | run, no prompt |
| `allow-edits` | run, no prompt | 3-option prompt with block reason | 3-option prompt, per call (as today) |
| `ask` | run, no prompt | 3-option prompt with block reason | 3-option prompt, per call (as today) |

- `bypass` entry keeps `/mode bypass confirm` (audited `mode.changed`, #271) and the persistent alert banner (#270); the shell risk consent in `$ASTRO_HOME/state.json` (#599) stays. `ASTRO_HOST_SHELL_CONFIRM_BYPASS` is removed; `astro doctor` lists it as obsolete if set.
- Fail-closed unchanged: no TTY → `ask` denies/pends (#262); approval timeout → deny (#526); `sandbox: false` still disables the shell; a declined consent still disables it for the session.

## 2. Policy: block becomes ask-with-reason

`evaluateShellPolicy` (`src/tools/shell-policy.ts`) computes the same outcomes, but rule-`deny`, `external_directory` deny and unparsable now return `decision: "ask"` with `origin` + `code` preserved as `reason` (`shell_rule_denied`, `external_directory`, `shell_unparsable`). They stay final only without TTY.

Path tokens inside a `run_command` command move from the executor's `hardBlockGate` (final) into `runCommandPolicyHint` as `ask` with origin `path_hard_blocked`; the full command is shown in the prompt. `hardBlockGate` stays final for every other tool — file tools keep ADR-0027 immutable.

In `bypass`, the executor maps shell-class hints (`deny` or `ask`) to `allow` for `run_command` / `run_tests` / `!cmd`; file tools are untouched.

## 3. Prompt contract (REPL + TUI share `toolPrompt`/`toolChoice`)

Shell prompts show the full command, the triggering part when compound, and the block reason when present:

`tool "run_command" (action shell, mode ask, command \`...\`, blocked: shell_rule_denied). [a] allow once, [d] deny once, [p] always (project): `

- `a`/`s` = allow this call only (`once`); `d`/`n` = deny this call only, nothing persisted; `p` = `always`: persist the prefix rule in project `shell.approvals` and allow this call. Any other answer denies (fail-closed, #546).
- `always` reuses `persistShellApproval` (#599/#650): prefix pattern only, cap 100, unsafe/secret patterns degrade to `once` with a notice; `detail.saves` names the exact pattern before answering.
- Saved `allow` approvals are evaluated before `shell.rules` and lift rule-deny / unparsable / external for the matching prefix (amends ADR-0034). Layer rule: a project-layer approval lifts project-layer rules; a `deny` from the global `$ASTRO_HOME` layer stays final. The config merge must carry each rule's layer; if it cannot, approvals win over denies from both layers and ADR-0038 documents that both files are user-owned.
- File-tool prompts keep the current 4-option shape (`s/a/r/n`); only shell prompts become the 3 options above.

## 4. Bypass free pass

- In `bypass`, host `run_command`, `run_tests` and `!cmd` execute without prompt and without the env var; `host_shell_confirmation_required` and `HOST_SHELL_BYPASS_CONFIRMATION_ENV` are deleted and their tests updated.
- The `/mode bypass confirm` text and the banner name the risk: every command runs on the host with user authority, without per-command review.
- Output still goes through redaction before truncation (I-03) and audit keeps only the 16-hex command hash (D-11) — bypass does not change I-03.

## 5. Audit

- `host_shell.decision` and `permission.decision` gain `reason` (the block code) and `grant` (`once`/`always`); `shell.approval.saved` / `shell.approval.degraded` also fire for lifted blocks.
- No raw command or output in audit/ledger; file-tool `path_hard_blocked` denials are unchanged.

## 6. Files and tests (RED first)

- `src/tools/shell-policy.ts` — ask-with-reason; approvals precedence. Tests: `tests/shell-rules.test.ts`.
- `src/tools/run-command.ts` — hint carries path tokens; bypass free pass; env constant removed. Tests: `tests/host-shell.test.ts`.
- `src/tools/executor.ts` — `hardBlockGate` skips `run_command` tokens (delegated to the tool), stays final otherwise; bypass maps shell hints to allow. Tests: `tests/hard-block-gate.test.ts`, `tests/permissions.test.ts`, `tests/security-f00.test.ts`.
- `src/chat/approvers.ts` + `src/tui/approvals.ts` — shared 3-option shell prompt. Tests: `tests/tui-shell.test.ts` + REPL approver tests.
- `src/tools/shell-approvals.ts` — writer unchanged, evaluation moves. Tests: `tests/shell-audit.test.ts`.
- `bun test` and `bun run typecheck` green before the PR; RED commits precede GREEN (docs/implementation-guide.md).

## 7. Docs (same PR)

- New `docs/adr/0038-blocked-shell-commands-ask.md` (≤60 lines): supersedes the deny-final and env-gate clauses of ADR-0034 and the command path-token clause of ADR-0027; old ADRs get a one-line "superseded by ADR-0038" pointer.
- `docs/security-threat-matrix.md`, `docs/invariants.md` (I-11), `README.md` (modes table, env var row), `docs/INDEX.md` (this spec + ADR-0038) in the same PR.
- Risks recorded in ADR-0038: `always` persists a command prefix (`cat *`), not a path — the prompt shows the exact saved pattern; bypass on the host sees the user filesystem/network (already true for the matrix, now also for blocked commands), compensated by the visible banner, consent and hashed audit.
