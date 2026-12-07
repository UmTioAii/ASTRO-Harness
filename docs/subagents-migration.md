# Subagents migration notes

Goal: describe what the background subagent runtime (#680, alpha.5) changed and what each existing configuration must do.

| Covers | Does not cover |
|---|---|
| User-facing changes, migration steps, limits and verification | Internal runtime design; see `docs/superpowers/specs/2026-11-25-subagents-design.md` and ADR-0008 |

## What shipped

| Behavior | Before #680 | After #680 |
|---|---|---|
| Default allowlist (D-07) | Six tools plus `question` | Also lists `subagent` |
| `subagent` tool | Not registered | Registered in the chat/TUI when a live parent epoch handle exists (ADR-0008 amendment); still filtered and fail-closed on plain `runTask` (I-01) |
| Child allowlists | Inherited from the parent | Never include `subagent`, `task`, `spawn_agent` or `agent_message`: depth is one, no grandchild (ADR-0008) |
| Legacy `task` delegation | Inline child execution | Foreground create through the composed runtime when a handle exists (#836); same `<run>.task.<uuid>` session stamp, zero wakes; without a handle the legacy path remains |
| Background results | n/a | Bounded automatic wakes coalesce settled results into one parent turn; foreground/wait cancellation stays independent |
| Audit | No `subagent.*` events | `subagent.admitted`/`refused`/`settled`/`follow_up`/`cancel`/`generation.*`/`close`, hash-only (I-03/I-04) |

## Migration steps

| Configuration | Action |
|---|---|
| No `agent.tools` (inherits the default) | Nothing to do: `subagent` is listed automatically; outside the chat/TUI it stays filtered and the executor remains fail-closed |
| Explicit `agent.tools` list | Add `"subagent"` to opt in; without it the deny-by-default behavior is unchanged (I-01) |
| Custom `agents.<name>` entries | Same rule: the child scope stays the intersection of role, request and parent allowlist, read-only with shell off |
| `agents.maxActive` | Optional; caps live parent + non-settled children per process (ADR-0037). Default root admission stays bounded |
| Existing `task` usage | No change required; resume (`session_id`), L1/L2/L3 and artifacts are untouched |

## Limits (spec §2/§5)

| Limit | Value |
|---|---|
| ID / agent name | 1–64 chars |
| Description | 1–160 chars |
| Prompt | 1–32,000 chars |
| `timeoutMs` | 1–110,000; default 30,000; only with `background: false` or wait |
| Notification payload | 8,192 bytes per entry |
| Wake batch | 32,768 bytes; 32 inbox entries |

## Observability and persistence

- Audit records only hashes, IDs and closed codes (I-03); the ledger stamps `executionRunID`. Child prompts never persist.
- `sessionID` (runtime) and `task.session_id` (legacy) are disjoint namespaces; resuming an adapter-born child fails closed (`session_missing`).

## Verification

| Command | Acceptance |
|---|---|
| `bun run smoke:subagent` | Exits 0 only if two gated provider requests genuinely overlap through `bun run dev` (fake TTY + loopback mock), the wake is bounded and the shutdown is clean |
| `bun test tests/subagent-e2e.test.ts` | Same real dev-path acceptance plus the default-configuration `runTask` filter check |

## Release notes (alpha.5)

- New read-only `subagent` tool in the default allowlist: background create/continue/wait/cancel with bounded automatic wakes, one-level depth and hash-only audit.
- Legacy `task` foreground delegation unified onto the subagent runtime when composed; no behavior change outside the chat/TUI.
- Reusable smoke `bun run smoke:subagent` proves two overlapping child generations through the real `bun run dev` entrypoint.
