# Project test command (`run_tests`)

Summary: `run_tests` runs the test command declared in `run.tests.command` on the same path as `run_command` — host with per-command approval (default) or explicit Docker — without a shell; the model picks no binary, argument or flag.

| Covers | Does not cover |
|---|---|
| Contract, config, execution, output, errors and audit of `run_tests` (F-15, #538) | The C5 completion gate, integration with golden tasks and multiple commands per project |

## Config

| Key | Type | Default | Rule |
|---|---|---|---|
| `run.tests.command` | `string[]` (argv) | absent | Executable + arguments, one item per argument. No auto-detection: without the key the tool returns `tests_not_configured` citing the key |
| `run.tests.timeoutMs` | integer > 0, up to `3600000` | `120000` | Execution ceiling; the sandbox timeout uses this value. Above 1h the load fails (`setTimeout` saturates and would fire in ~1 ms) |

`["bun test"]` is refused at load with a message asking for `["bun", "test"]`: a single item with a space is a shell string disguised as argv. An unknown key in `run.tests` also fails.

```json
"run": { "tests": { "command": ["bun", "test"], "timeoutMs": 120000 } }
```

## Contract

`run_tests({ filter? })`

- Without arguments, it runs exactly `run.tests.command`.
- `filter` (up to 200 characters) is **one** argv item appended at the end; never concatenated nor interpreted. Empty, with a control character (`\n`, `\0` — checked on the raw value, before `trim`) or starting with `-` it is `invalid_input` — no flag comes from the model.
- An unknown field in the input is `invalid_input`: the command only comes from config.

## Execution

| Aspect | Behavior |
|---|---|
| Sandbox | Follows the same `shell.mode`/`sandbox` as `run_command` (#599): host with per-command approval is the default; `true`/`"docker"` uses an ephemeral `docker run`, `--network none`, read-only rootfs, `:ro` masks of `.git`/hard-block, cwd bind-mounted |
| Shell | None: on the host the configured argv is spawned item by item; in Docker it becomes the container's `cmd` (`dockerArgvNoShell`) |
| `sandbox: false` | Refuses with `sandbox_required_for_shell` without touching the host (I-19), same as `run_command` |
| `sandbox` absent/`"auto"` | Runs on the host behind the same gate/approval as `run_command`; the `filter` is confined to the cwd (it refuses `external_directory` outside it, including via symlink/glob) and a critical path (`.env*`, `.git/*`) is denied with `path_hard_blocked` |
| `sandbox: true`/`"docker"` | Enables the Docker path; without a daemon the refusal is explicit with `sandbox_required_for_shell`, without downgrading to the host |
| Env | On the host it uses `sanitizedEnv` (secret names removed); in the container, the docker CLI's minimal env (I-03) |

## Output

Compact JSON: `{ command, exitCode, durationMs, truncated, output }`, plus `timedOut: true` or `cancelled: true` when applicable. Each item of `command` goes through `redactSecrets`, same as the audit.

| Case | Result |
|---|---|
| Exit 0 | `isError` absent; output up to the cap by the **head** |
| Exit != 0 | `isError: true` with the code and the output up to the cap by the **tail** (where the report lives) |
| Timeout | `isError: true`, `exitCode: null`, `timedOut: true`; container removed |
| Cancelled | `isError: true`, `exitCode: null`, `cancelled: true`; container removed. **Via executor** the tool does not even deliver that JSON: the executor's `AbortSignal` wins the race and the model receives `cancelled: the tool "run_tests" was interrupted` (live message, translated with the executor in PR #821) |
| Above the cap | `truncated: true`; the `MAX_OUTPUT` ceiling (10 000 characters) applies to the **whole JSON**, the same as `run_command` |

A control character escapes to 2-6 characters in the JSON; that is why the envelope is measured already serialized and cut by code point (never slicing the JSON string, which would become invalid JSON). The output goes through `redactSecrets` **before** any cut (ADR-0027, I-03).

## Approval and audit

- Manifest: `class: "shell"`, `permission: "execute"`, `sideEffects: "process"`, `retryable: false`, `idempotent: false`. The class is `shell` because it runs a project process: the matrix (PERM-01) asks for approval in `ask` and `allow-edits` and releases in `bypass`; an agent profile of `read-only`/`write` is denied before execution.
- Prompt: the tool implements `Tool.approvalDetail` and delivers the config command (with the `filter`, when valid) as the material detail; the executor normalizes (one line, redacted; whole command, no elision). Without this section, the prompt would say only `run_tests`.
- It only runs with `run_tests` in `agent.tools` (I-01); it does not enter `DEFAULT_AGENT_TOOLS`.
- Audit: the `tests.result` event with `{ command, exitCode, durationMs, truncated, isError }` — redacted command and **never** the test output. `tool.call`/`tool.result` stay without content.
- An eval scenario (`src/eval/scenario.ts`) refuses `run_tests` on the allowlist and `run.tests` in the config: the golden is hermetic and declares no project test command.