# ADR-0031: shell in `auto` — Docker when available, host with approval

- Status: superseded by ADR-0034 (#599); the env-gate clause in Decision is additionally superseded by ADR-0038 (#714): `ASTRO_HOST_SHELL_CONFIRM_BYPASS` is removed and `bypass` is a free pass with the visible risk warning
- Date: 2026-11-20
- Issue: #474
- Related decisions: D-24, I-03, I-11, I-19, ADR-0027

## Context

`run_command` only executed in a Docker container (ADR-0027) and `sandbox: false` disabled the shell entirely. On a machine without Docker the shell was unusable, even with the user willing to approve every command. Issue #474 asks for an `"auto"` mode: use the sandbox when it exists and, when it does not, the host with per-command approval.

## Decision

`tools.run_command.sandbox` accepts three values; the **default is `"auto"`** (absent = `"auto"`, and `astro.config.example.json` documents the value):

- `"auto"` (default): **Docker when available**; without Docker, **host with per-command approval**.
- `true`/`"docker"`: **Docker only**; without Docker it refuses (`sandbox_required_for_shell`), no fallback.
- `false`: shell off (I-19).

Docker remains the preferred and recommended path for untrusted repositories; the host is the fallback that keeps the shell usable without a daemon.

Every host command goes through: allowlist/ceiling and the executor's permission gate (the prompt shows the whole command, no elision, and no session-grant reuse), a hard-block of path-like tokens (I-11), sanitized env (`secrets.ts`), redaction BEFORE truncation (I-03) and audit `host_shell.decision` with only decision/mode/shell — never the command or output. The host only executes behind the `ToolExecutor`; a direct call refuses `host_shell_requires_gate`. In `bypass` the host refuses with `host_shell_confirmation_required` unless `ASTRO_HOST_SHELL_CONFIRM_BYPASS=1`, because `bypass` does not open a prompt and the mode read is the one of the executor that authorized the call. The TUI's `!cmd` follows the same rule in `bypass`: even typed by the human, it requires the env var — the `!` channel carries no written confirmation; the refusal is explicit. *(This clause is superseded by ADR-0038 (#714): the env gate is removed; `bypass` is a free pass behind the visible risk warning.)*

`shell.default` (written by `/shell` after `confirm`) only applies if a shell exists on the machine; absent = `shell_not_available`, no silent swap. The project may harden the global (Docker or off), never reopen the host with `"auto"` when the global forces Docker; an `"auto"` inherited from the global stays `"auto"` if the project declares nothing. `run_tests` keeps its own rule: it requires explicit Docker.

## Consequences

- Gain: a usable shell with or without Docker; Docker is preferred when it exists and can be forced by config.
- What the host **loses** compared to Docker: network isolation (`--network none`), a read-only rootfs, `:ro` masks for `.git`/hard-blocks, `HOME=/tmp` and git neutralization. The command sees the user's FS and network and can reach processes/credentials outside the tools' reach; the hard-block only matches literal tokens, so expansion like `$HOME/.astro/...` is not caught lexically.
- What **compensates**: per-command approval with the command in the prompt, allowlist/ceiling, hard-block at dispatch, sanitized env, redaction before truncation, audit without output and an extra confirmation in `bypass`. It is not equivalent to Docker: use `sandbox: true` in an untrusted repository.
- Invariants affected: I-11 (Docker preferred, host is the fallback), I-03, I-19.

## Rejected alternatives

- Always host: ignores available Docker and loses isolation for no reason.
- Docker as the default: fails on a machine without a daemon and keeps the shell unusable.
- `sandbox: false` as host: silent and without a per-command prompt; kept as "shell off".
- Auto-approving in `bypass`: arbitrary commands without human review.
