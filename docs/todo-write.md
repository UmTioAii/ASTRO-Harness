# Run plan (`todo_write`)

Summary: `todo_write` keeps the run's plan in memory, replaces the whole list and returns the compact plan. The tool writes no file; an output above the cap may become an executor artifact, already redacted.

| Covers | Does not cover |
|---|---|
| Contract, validation, state, disk and audit of `todo_write` (F-17, #539) | The TUI task panel (T2) and the `/todos` command |

## Contract

`todo_write({ items: [{ content, status }] })`

- `items` replaces the run's plan; `items: []` clears it.
- `status`: `pending` | `in_progress` | `done`.
- `content`: a non-empty string after `trim`, up to 200 characters; a duplicate is compared on the trimmed text **before** redaction, so two different keys do not collide into `[REDACTED]`.
- Maximum of 50 items.
- Output: `{ total, pending, in_progress, done, items }` in compact JSON, for the model to see what is missing.
- The stored and returned `content` goes through `redactSecrets` and is cut by code point (never splitting a surrogate pair).

## Where the state lives

`TodoPlanStore` (`src/tools/todo-write.ts`): in process memory, one entry per `ctx.run`.

| Situation | The plan... |
|---|---|
| Turns of the same chat session (`runId` reused) | survives: `AgentSession` injects the same store into `RunOptions.todoPlans` |
| `astro run`, eval, replay (one run per process) | lives only until the run ends |
| `task` subagent (own run `<pai>.task.<uuid>`, kept verbatim) | is another one: the child starts empty and does not change the parent's plan |
| `spawn_agent` subagent and multi-agent run | share the parent's `ctx.run`: **the last `todo_write` wins**; the plan is not isolated per agent |
| Process restarted | does not exist: the plan is never persisted |

The plan is **display-only**: only the model itself reads it (the tool returns the list). Nothing in the runtime — gate, budget, conclusion or handoff — depends on it until T2 reads it.

## What the tool writes

`todo_write` does not open, create or modify a file, and receives no path in the input: `.astro/`, `protectedPaths` and path confinement (I-11) are not touched by the tool.

That does not prevent an **executor** artifact: every tool that returns more than the effective output cap (CMP-10, ADR-0015) has the complete result, already redacted, recorded in `.astro/outputs/<run>/<call>-<hash>.txt`, with a header + head + tail in the context. A large plan (near the 50×200 ceiling) can produce that file with the **redacted** text of the items; audit and ledger keep only counts. `sideEffects: "none"` describes the tool, not the executor, and therefore remains.

## Validation

Invalid input becomes a `ToolResult` with `isError: true` and `code: "invalid_input"` — the open policy-reason field, so `failure` stays within the closed four-code taxonomy of `docs/tools-contract.md` — and the previous plan stays intact: an object without `items`, an unknown field, an item that is not an object, empty `content`, `content` above the ceiling, repeated `content`, a `status` outside the vocabulary and a list above 50 items. The message cites the index and the field, never the item's text.

## Audit and manifest

- `todo.updated` carries `{ total, pending, in_progress, done }`: counts only. The text is model output and does not go to the audit (I-03); `tool.call`/`tool.result` stay without content.
- The audit append happens **before** `store.set`: if the audit fails (fail-closed lock), the previous plan remains and the run is not left with unrecorded state.
- Manifest: `risk: low`, `permission: read`, `class: read_common`, `sideEffects: none`, `idempotent: true`. `read_common` is the class of "no external effect" — the gate vocabulary (PERM-02) has no class for ephemeral run state, and declaring `edit`/`write` would make the tool ask for write approval on every plan without writing anything.
- It only runs if `todo_write` is in `agent.tools` (I-01); it does not enter `DEFAULT_AGENT_TOOLS`.
