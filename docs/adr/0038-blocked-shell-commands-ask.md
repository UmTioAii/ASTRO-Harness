# ADR-0038: blocked shell commands ask instead of hard-deny

- Status: accepted; supersedes the deny-final and env-gate clauses of ADR-0034 and the command path-token clause of ADR-0027
- Date: 2026-11-30
- Issue: #714
- Spec: `docs/superpowers/specs/2026-11-30-shell-blocked-commands-ask.md`
- Related: ADR-0027, ADR-0034, I-01, I-03, I-11, I-19, D-11, #474, #599, #650

## Context

ADR-0034 made rule-`deny`, `external_directory`, unparsable commands and the `bypass` env gate final denies, and ADR-0027 hard-blocked path tokens inside a `run_command` command at dispatch. In `ask`/`allow-edits` a blocked command was refused without a prompt, so no command the model needed could be approved by the user. #714 turns every host-shell block into a decision the user can make.

## Decision

| Clause | Contract |
|---|---|
| Askable blocks | In `ask`/`allow-edits`, every host-shell block — rule `deny` (`shell_rule_denied`), `external_directory`, unparsable (`shell_unparsable`), hard-block path tokens inside a `run_command` command (`path_hard_blocked`) — is a 3-option prompt (`allow once` / `deny once` / `always` project) showing the full command and the block reason. File tools keep the ADR-0027 immutable hard-block in ALL modes; the executor hard-block gate stays final for every tool except `run_command` tokens. |
| Bypass free pass | `bypass` runs host `run_command`/`run_tests`/`!cmd` with no prompt, behind the visible risk banner and `/mode bypass confirm`. `ASTRO_HOST_SHELL_CONFIRM_BYPASS` is removed; `astro doctor` flags it as obsolete when set. `consent`-deny and `allow_invalid` stay final even in bypass. |
| `always` persists a prefix | `always` writes a command-prefix rule to `shell.approvals` in the project config, evaluated before `shell.rules`; the prompt names the exact persisted pattern via `detail.saves`. RISK (accepted): the pattern is a prefix, not a path — `cat *` also covers other paths; the user sees the exact pattern before answering. |
| Layer fallback | `ShellPolicyConfig` carries no layer provenance, so a saved approval wins over denies from BOTH layers (project and global `$ASTRO_HOME`). Both files are user-owned; this is the documented fallback of the #714 spec. |
| `path_hard_blocked` asks every call | A `path_hard_blocked` token still asks on EVERY call even after `always` saved the command prefix — the lift list covers rule-deny/unparsable/external only; the ADR-0027 immutable tier is never silently lifted. |
| Audit | Audit keeps only the 16-hex command hash (D-11/I-03); the block reason (`reason`) and the grant (`once`/`always`) ride the `host_shell.decision`/`permission.decision` records. |

Fail-closed is unchanged: no TTY/approver → deny/pend (#262); approval timeout → deny (#526); `sandbox: false` still disables the shell; a declined consent still disables it for the session.

## Consequences

- No host-shell command is silently refused in `ask`/`allow-edits`; the user decides each block, once or per project.
- Accepted risk: `always` is prefix-granular (clause 3) and `bypass` now runs previously blocked commands on the host (clause 2) — compensated by the persistent banner, the risk consent, the per-call prompt in the other modes and the hashed audit.
- ADR-0034 keeps its host-default, consent and hashed-audit clauses; ADR-0027 keeps its immutable file-tool tier.

## Alternatives discarded

- Deny-final with a "how to allow" hint: the model cannot recover the run.
- Carrying rule layer through the config merge: larger change; the clause-4 fallback is documented instead.
