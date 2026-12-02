# ADR-0020: event bus — contract and timeline event model

- Status: accepted
- Date: 2026-11-05
- Issue: #369
- Related decisions: ADR-0002, ADR-0010, ADR-0014, ADR-0021 (to open), ADR-0022 (to open), I-03, I-18, I-19

## Context

The current TUI keeps its own list of entries (user/assistant/info/error) and the runtime returns only `{final, steps, messages}`; tool calls, commands, diffs and system events never reach the timeline. The v3.0 plan needs a single timeline, without a second source of truth and without coupling the UI to the runtime.

## Decision

**Envelope.** Every event is `{v: 1, id, seq, sessionId?, runId, agentId, kind, at, durability, payload}`. `id` is unique; `seq` is monotonic per session/process and is delivery-order, distinct from the ledger's `seq`; `sessionId` is null in a one-shot run; `durability` is `ledger|session|ephemeral` (the kind mapping is ADR-0021's). `payload` is JSON-safe, with a size cap; the emitter never blocks the runtime.

**Timeline events.** `turn.started`, `message.user`, `message.assistant.delta` (ephemeral), `message.assistant.done`, `reasoning.delta` (ephemeral), `command.started`, `command.finished`, `tool.call`, `tool.result`, `file.diff`, `system`, `turn.finished`, `error`. `system.payload.type` covers `model.changed`, `billing.changed`, `effort.jump`, `compaction.completed`, `checkpoint.written`, `config.changed`, `config.migrated`; `subagent.*` waits for the multi-agent extension.

**Delivery and ordering.** Transport 2a is in-process (`onEvent` in `runTask`/`runAgentSession`); 2b is a local server carrying the same envelope. Subscribers receive in `seq` order; a subscriber exception is isolated. Ephemeral deltas may be coalesced/dropped under backpressure; final events (`done`/`result`/`error`/`system`) and persisted ones are never dropped. The TUI reconciles by `id` and `seq`, without state of its own; on reconnect/restart it reloads the session store + ledger (ADR-0010/0002) and ignores events below the high-water mark.

**Persistence and replay.** The bus is not a source of truth: `ledger` is decision/usage/system (ADR-0002), `session` is message/tool (ADR-0010), `ephemeral` lives only in memory. A persisted `file.diff` is a reference/hash or a capped artifact; `config.changed` never carries a secret value; `reasoning.delta` never persists. Replay rebuilds the decision from the ledger without the stream (ADR-0022); the 2a timeline does not depend on the server.

**Security.** `message.user` is displayed as typed live; persistence to the session store applies sanitize-on-write and audit/ledger keep only `taskHash` (D-11, I-03). A persisted event payload or one delivered outside the process is sanitized; `file.diff` follows the path class (hard-block omitted, sensitive redacted). The bus is for UI/observability, not a channel between agents (I-18); local transport and auth live in the security ADR.

## Consequences

- Gain: a single timeline, with live deltas and rebuildable state, without a second source.
- Cost: `onEvent` in the runtime and in `AgentSession`; delta coalescing; a versioned envelope schema.
- Invariants affected: I-03 (payload sanitized/persisted), I-18 (no peer-to-peer channel), I-19 (never block safe shutdown).

## Rejected alternatives

- TUI reading the ledger directly: no live deltas and creates coupling/a second state.
- Persisting all events in the ledger: would bloat the ledger with stream and sensitive content.
- A single generic `update` event for everything: loses semantics and complicates replay/render.
- Blocking deltas (backpressure on the runtime): would delay the run because of the UI.
- A server in 2a: would delay the timeline; the same envelope lets us swap the transport later.
