# ADR-0022: event bus ↔ ledger — replay

- Status: accepted
- Date: 2026-11-05
- Issue: #376
- Related decisions: ADR-0002, ADR-0010, ADR-0020, ADR-0021, I-03, I-06, I-19

## Context

The bus delivers live deltas, but ephemeral deltas can drop and the delivery `seq` restarts with the process. Replay needs a durable order and a source that does not depend on the stream; the ledger and the session store already are those sources. What remains is to say how persisted events correlate and what replay rebuilds.

## Decision

**Source and order.** Replay reads the ledger (decision/usage/system, monotonic `seq` under lock, ADR-0002) and the session store (messages/tool calls, ADR-0010). The bus `seq` is delivery-order and not durable; it does not replace the ledger `seq`. The bus may restart from zero; the TUI reloads the stores and uses the high-water mark.

**Persisted events are projections.** A `ledger` event carries `payload.ref` = `ledgerSeq` (or the artifact id); a `session` event carries `payload.ref` = `messageId`/`toolCallId`. The envelope `id` is UI correlation, not the replay key. The same fact is not written twice: the ledger is the decision; the session store is the message.

**What replay rebuilds.** Runs/agents/state (`run_state`, `agent`), usage/cost (`usage`), budget (`budget`), compaction/checkpoint, `subagent.*` and recorded config/system choices. The timeline is a projection: messages/tool calls come from the session store (the plan's "raw history", ADR-0010); system events come from the ledger/audit; the ledger does not duplicate messages. Reasoning: replay uses only metadata (`reasoningTokens`, duration, `exposed`, HMAC), never the text. Deltas and streams are not reproduced. Gaps/inconsistency become `replay_incomplete`, never a partial replay; `--resume` keeps using the tree/ledger (ADR-0010/0014).

**Security.** Replay reads neither reasoning nor stream; `file.diff` replay uses the persisted redacted diff/artifact; `config.changed` replay uses the non-secret diff; no replay path bypasses I-03.

## Consequences

- Gain: deterministic replay without depending on the bus; UI and audit share the same truth.
- Cost: `payload.ref` on persisted events; merge by `ref` in the TUI; gap/replay tests.
- Invariants affected: I-06 (replay), I-19 (safe resume), I-03 (no stream/secrets).

## Rejected alternatives

- Replaying the bus stream: not durable, with dropped deltas and reasoning.
- Rebuilding from the TUI: a second source of truth.
- Persisting all events in the ledger: would duplicate messages/stream (ADR-0021).
- Using the bus `seq` as durable: process restart breaks the order.
