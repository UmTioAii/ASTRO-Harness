# ADR-0021: event bus — persistence per event type

- Status: accepted
- Date: 2026-11-05
- Issue: #376
- Related decisions: ADR-0002, ADR-0010, ADR-0020, ADR-0022, I-03, I-04

## Context

ADR-0020 defines the envelope and the `durability` field, but does not decide where each kind persists. Persisting everything in the ledger bloats the log and mixes stream with decision; persisting nothing loses replay. The split must be explicit to avoid a second source of truth and to keep sensitive content out.

## Decision

**Persistence table.** `durability` is assigned by the producer according to the kind; divergence between kind and field is a test/contract error.

| kind | destination | rule |
|---|---|---|
| `turn.started`/`turn.finished` | ephemeral | live timeline; replay derives turns from `usage`/messages |
| `message.user` | session | shown live; stored sanitized; audit/ledger keep only `taskHash` |
| `message.part` (alias `message.assistant.delta`) | ephemeral | coalesced stream; never stored |
| `message.assistant.done` | session | sanitized content; no reasoning |
| `reasoning.part` (alias `reasoning.delta`) | ephemeral | text never persists; metadata only |
| `session.updated` | ephemeral | UI invalidation/state; never stored |
| `tool.call.stream` | ephemeral | tool stream; never stored |
| `command.started`/`command.finished` | session | command/output sanitized and truncated; exit code/duration |
| `tool.call` | session | sanitized args; the ledger records usage/cost when any |
| `tool.result` | session | sanitized/truncated output; typed error |
| `file.diff` | ledger | redacted diff with cap; above the cap it becomes an artifact + reference/hash; hard-block omitted, sensitive redacted, normal verbatim |
| `system` | ledger/audit | `model.changed`, `billing.changed`, `effort.jump`, `compaction.completed`, `checkpoint.written`, `config.changed`, `config.migrated`; no secret values |
| `subagent.launched`/`subagent.completed` | ledger | orchestration event; multi-agent implementation later |
| `error` | ledger/audit | sanitized message; no secret |

**Write.** The bus does not persist: the destination owner writes (append-only ledger under lock, ADR-0002; session store per `session_id/agent_id`, ADR-0010) before or at emit time. A persisted-write failure is an error of the run/owner, never a "ghost" event on the bus. `ephemeral` never touches disk.

**Message history.** The plan's "raw history" is the session store (messages/tool calls, ADR-0010); the ledger keeps decision/usage/system. The same fact is not duplicated in both: a persisted event is a projection with `payload.ref` pointing at the durable record.

**Reasoning.** The ledger/`usage` keeps only metadata (`reasoningTokens`, duration, `exposed`) and the content HMAC when that layer exists; the text never persists. The HMAC key and its rotation live in the security ADR.

**Sanitization.** Message/tool content passes through `redactSecrets` before writing; `file.diff` follows the path class (`hard-block` omitted, `sensitiveButUseful` redacted, normal verbatim); `config.changed` stores only non-secret keys/diff; reasoning never. The ledger gains no stream payload.

## Consequences

- Gain: one persistence rule, lean ledger and replay without stream.
- Cost: versioned table and per-kind tests; every event evolution defines the destination.
- Invariants affected: I-03 (sanitization), I-04 (audit), I-06 (replay).

## Rejected alternatives

- Persist all events in the ledger: stream and sensitive content would bloat the log.
- Persist nothing: loses decision/usage and replay.
- TUI persists: a second source of truth.
- Store reasoning: violates I-03 and the metadata contract.
