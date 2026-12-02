# ADR-0015: session compaction, output limits and per-provider token counting

- Status: accepted
- Date: 2026-10-28
- Issue: #120
- Related decisions: D-10, D-22, ADR-0010, ADR-0014

## Context

Context windows are finite. The compaction part of F-08 (CMP-1..12) needs its own artifact — `HandoffArtifactV1` carries only `compaction?`/`truncated`/counts — and depends on per-provider token counting, which needs a new ID: D-18 is the error taxonomy (Q-06 forbids the reuse).

## Decision

**Trigger and recent part (CMP-1, CMP-2).** Compact when the estimate reaches `window − reserve`; without `buffer`, reserve = max(15% of the window, 16,000); an explicit buffer replaces the default and is ignored if ≥ window. The recent part has 15,000 tokens of messages, without system prompt nor `AGENTS.md`, cut at the start of a user message; when there is a previous turn, the last user message is preserved (bounded by one message). In a single-task run after tools, the cut goes to the assistant owning the tool call/result pair — never in the middle of the pair. The artifact's `Active` is the start of the last user message, clipped at 500 chars; at levels 3–4 the summary receives the start of the text (4,000 chars). Counted with the active model's tokenizer, otherwise 4 chars/token marked estimate; the window shortens the recent part to fit system + artifact + reserve, and context already above the window compacts even without projecting below the trigger.

**Integrity and artifact (CMP-3, CMP-4, CMP-5).** Never compact in the middle of a tool call/result pair. `CompactionArtifactV1` (`src/compaction/types.ts`) with sections Active, Blocked, Next Move, Relevant Files (max 15), Important Context; fields shared with handoff are copied; the summary request does not call tools. Reduction in 5 levels: full → clipped outputs (2,000 head + 2,000 tail) → outputs removed and inputs clipped → only clipped user text → omitted.

**Breaker and retry (CMP-6, CMP-7).** The breaker gates only the model summary. Three consecutive summary failures pause the model for 5 min (`compaction.paused` in the audit); while paused, compaction still runs through the model-free extractive path (`deterministicSummary`, audited as `compaction.degraded`), so a paused breaker never interrupts the run. `/compact force` still resets the counter and records `compaction.manual`; the counter lives in the ledger (`compaction.failure_count`) and survives `--resume`. Only transient summary errors (`transient_rate_limit`, `outage`, `network_timeout` — D-18) are retried, with an abortable exponential backoff (`compaction.maxRetries`, `compaction.retryBackoffMs`); a deterministic error (invalid model, auth, oversized request, raw `TypeError`) goes straight to the extractive path; a classified provider error is audited with its D-18 class (for example `auth`) and any other error with the stable code `unclassified`. Provider size rejection → compact and retry once; second rejection → error; when the extractive fallback cannot reduce the context, the provider's own rejection surfaces. `AGENTS.md` returns to the context after compaction (CMP-8).

**Background (CMP-9, #449).** After a step that will still call the provider, compaction is scheduled on a depth-1 queue (`src/compaction/background.ts`) and the next completion consumes the ready artifact without summarizing inline. It prewarms once per 2k-token growth; `take()` aborts the in-flight job before matching prefix/identity — including when it consumes a valid artifact from disk — so no summary is paid twice. The result is written atomically (tmp+rename) with a readiness marker and provider/model/window/buffer identity; a partial artifact, another turn, another model or a failure fall back to synchronous compaction. A background failure is audited once per snapshot and never records a compaction ledger entry or increments the breaker counter; it never rejects the turn, and the inline path decides. A ready artifact summarized before a breaker pause is not consumed while the breaker is paused nor after the pause expires without a fresh model probe, so it never clears the breaker counter. The run waits for the in-flight job on shutdown, deletes the unconsumed artifact and sweeps `*.tmp`. The ceiling is re-evaluated after the drain without overwriting an already recorded terminal error. `/compact force` and the `CompactionArtifactV1` schema do not change; the audit gains `compaction.degraded` (extractive fallback) and `compaction.paused` (breaker opened).

**Output limits (CMP-10..12).** Cap per output = min(8000 tokens, 5% of the window); the excess becomes a file with head, tail and source reference (path/URL/tool-call id; unrecoverable → `truncated_unrecoverable`). `read_file` paginates 350 lines with overlap 10; `grep` gains `page` with `{results, total, page, hasMore}`.

**Per-provider counting (Q-06).** Counting gets the new ID **D-22** in `docs/decisions.md`: pure, deterministic, without provider calls and without secrets (I-03); native tokenizer when it exists, 4 chars/token estimate marked; never reports zero when unknown. The D-22 row in the table and the `roadmap-complementar` adjustment land in the S-19 (#136) PR.

**Implementation (S-17, #134).** `src/compaction/` implements trigger/reserve, recent part, levels 1–5, artifact (`types.ts`), breaker in the ledger (`breaker.ts`) and the runtime that compacts before the call and retries once on overflow (`runtime.ts`). A window that cannot fit the reserve (e.g. 8k with the 16k default) does not compact. `/compact force` records `compaction.manual` and zeroes the counter.

**Ledger.** This ADR owns the `compaction` kind: `failure_count`, `manual` (schema in #122).

**Summary model (CMP-13).** `compaction.summaryModel` (`provider/id`) is resolved through the registry: the summary call goes to the provider of the chosen model with the bare model id, and usage/ledger record the resolved model. A ref that cannot be resolved keeps the active model instead of sending an invalid id that would fail every compaction. Wired through the `resolveModel`/`providerFor` session options (`src/core/session.ts`, `src/core/app.ts`); `summaryProvider` stays a no-op hint.

## Consequences

- Gain: long sessions fit the window with a predictable cut and a persistent breaker.
- Cost: S-17 (#134) compacts, S-16 (#133) limits outputs, S-19 (#136) counts; config gains `outputLimit`.
- Invariants affected: I-03 (artifact and outputs sanitized), I-19 (breaker survives resume).

## Alternatives discarded

- Reusing `HandoffArtifactV1`: it does not have the compaction sections; it carries handoff fields.
- Counting as part of D-18: Q-06 forbids — error taxonomy ≠ token counting.
- Compacting in the middle of a tool call/result pair: loses the in-flight result.
