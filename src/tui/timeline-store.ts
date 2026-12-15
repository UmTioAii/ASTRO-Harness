/** Live turn state for the TUI timeline (#635): maps events to entries, bodies under callId. No Ink, no I/O. */
import type { TurnEvent } from "../chat/turn-events";
import type { ChatMessage } from "../providers/types";
import type { TimelineEntry, TimelineState, TimelineTurn, TimelineTurnStatus, TimelineView } from "./timeline";

type ToolEntry = Extract<TimelineEntry, { kind: "tool" }>;

/** #1036: preview cap per tool body kept in committed history entries. */
export const BODY_PREVIEW_CHARS = 200;

/**
 * Owned copy of the preview: a bare slice shares the parent string in this
 * runtime, so the whole payload would stay alive through the preview (#1036).
 */
function ownedPreview(body: string, limit: number): string {
  // Never cut a surrogate pair in half: the Buffer roundtrip would replace the
  // lone half with U+FFFD, so a boundary inside a pair steps back one unit.
  const last = limit - 1;
  const cut = body.charCodeAt(last) >= 0xD800 && body.charCodeAt(last) <= 0xDBFF ? last : limit;
  return Buffer.from(body.slice(0, cut), "utf8").toString("utf8");
}

export class TimelineTurnStore {
  readonly id: string;
  readonly prompt: string;
  #entries: TimelineEntry[] = [];
  #results: Record<string, string> = {};
  #status: TimelineTurnStatus = "running";
  /** True while the current round's reasoning is being streamed as deltas (#679). */
  #liveReasoning = false;

  constructor(id: string, prompt: string) {
    this.id = id;
    this.prompt = prompt;
  }

  get turn(): TimelineTurn { return { id: this.id, prompt: this.prompt, entries: this.#entries, status: this.#status }; }
  get status(): TimelineTurnStatus { return this.#status; }
  get results(): Readonly<Record<string, string>> { return this.#results; }

  /** Last reasoning slot of the live completion; -1 when none is open (#679). */
  #lastReasoningIndex(): number {
    for (let index = this.#entries.length - 1; index >= 0; index--) {
      if (this.#entries[index]!.kind === "reasoning") return index;
    }
    return -1;
  }

  /** Returns true when a rendered line changed; `round.start` only orders. */
  apply(event: TurnEvent): boolean {
    switch (event.kind) {
      case "round.start":
        // A new completion starts a new reasoning block (#679) and a new live answer (#729).
        this.#liveReasoning = false;
        this.#entries = this.#entries.filter((entry) => entry.kind !== "answer");
        return false;
      case "reasoning": {
        // One block per completion; empty text never becomes a placeholder line.
        if (event.text.trim() === "") return false;
        // A streamed delta of this same completion may already hold the block (even
        // if a tool line interleaved): replace that slot instead of appending.
        const index = this.#liveReasoning ? this.#lastReasoningIndex() : -1;
        if (index >= 0) {
          const next = [...this.#entries];
          next[index] = { kind: "reasoning", text: event.text };
          this.#entries = next;
        } else {
          this.#entries = [...this.#entries, { kind: "reasoning", text: event.text }];
        }
        this.#liveReasoning = false;
        return true;
      }
      case "reasoning.delta": {
        // Live tail (#679): grow the current round's reasoning block, or open a new one.
        const index = this.#liveReasoning ? this.#lastReasoningIndex() : -1;
        if (index >= 0) {
          const current = this.#entries[index] as Extract<TimelineEntry, { kind: "reasoning" }>;
          const next = [...this.#entries];
          next[index] = { ...current, text: current.text + event.text };
          this.#entries = next;
        } else {
          this.#entries = [...this.#entries, { kind: "reasoning", text: event.text }];
        }
        this.#liveReasoning = true;
        return true;
      }
      case "answer.delta": {
        // Live answer (#729): one entry per turn, grown by the streamed tail. The
        // committed answer still arrives through the session's final text, so
        // `complete` drops this entry instead of printing the answer twice.
        const index = this.#entries.findIndex((item) => item.kind === "answer");
        const next = [...this.#entries];
        if (index < 0) next.push({ kind: "answer", markdown: event.text });
        else {
          const current = next[index] as Extract<TimelineEntry, { kind: "answer" }>;
          next[index] = { ...current, markdown: current.markdown + event.text };
        }
        this.#entries = next;
        return true;
      }
      case "tool.start": {
        const entry: ToolEntry = {
          kind: "tool", callId: event.callId, name: event.name, arguments: event.arguments, status: "running",
        };
        // One entry per callId (ADR-0035): a repeated start replaces the same slot.
        const index = this.#entries.findIndex((item) => item.kind === "tool" && item.callId === event.callId);
        const next = index < 0 ? [...this.#entries, entry] : [...this.#entries];
        if (index >= 0) next[index] = entry;
        this.#entries = next;
        return true;
      }
      case "tool.end": {
        const index = this.#entries.findIndex((entry) => entry.kind === "tool" && entry.callId === event.callId);
        if (index < 0) return false;
        const current = this.#entries[index] as ToolEntry;
        const next = [...this.#entries];
        // Same slot, same callId: an entry changing status never reflows the lines above it.
        next[index] = {
          kind: "tool", callId: current.callId, name: current.name, arguments: current.arguments,
          status: event.isError ? "failed" : "ok", durationMs: event.durationMs,
        };
        this.#entries = next;
        return true;
      }
      case "question": {
        // A pending question is pinned (priority 0): it is never clipped by the
        // live-area cap (ADR-0035, #726). One entry per id: a repeated start replaces the slot.
        const entry: Extract<TimelineEntry, { kind: "question" }> = {
          kind: "question", id: event.id, header: event.header, question: event.question,
          options: event.options, multiple: event.multiple, answers: [], resolved: false,
        };
        const index = this.#entries.findIndex((item) => item.kind === "question" && item.id === event.id);
        const next = index < 0 ? [...this.#entries, entry] : [...this.#entries];
        if (index >= 0) next[index] = entry;
        this.#entries = next;
        return true;
      }
      case "question.end": {
        const index = this.#entries.findIndex((item) => item.kind === "question" && item.id === event.id);
        if (index < 0) return false;
        const current = this.#entries[index] as Extract<TimelineEntry, { kind: "question" }>;
        const next = [...this.#entries];
        next[index] = { ...current, answers: event.answer, resolved: true };
        this.#entries = next;
        return true;
      }
      case "turn.end":
        this.complete(event.status);
        return true;
    }
  }

  /** Fallback when the session ends without a `turn.end` (for example a thrown turn). */
  complete(status: TimelineTurnStatus): void {
    this.#status = status;
    if (status === "running") return;
    // The live answer entry is dropped on commit (#729): the session's final answer is
    // committed by the caller, so keeping the streamed copy would print it twice.
    this.#entries = this.#entries.filter((entry) => entry.kind !== "answer");
    this.#entries = this.#entries.map((entry) =>
      entry.kind === "tool" && entry.status === "running" ? { ...entry, status: "failed" } : entry,
    );
  }

  /** Bodies are keyed by `callId` only; `tool.end.resultKey` is never a store key. */
  setResult(callId: string, body: string): void { this.#results = { ...this.#results, [callId]: body }; }
  /**
   * Bounded previews for the committed entry (#1036): history keeps at most
   * `BODY_PREVIEW_CHARS` per body so an expanded tool still renders output,
   * while whole payloads never stay reachable for the whole session (measured
   * before the fix: ~4 MB retained per 25 turns).
   */
  historyResults(): Record<string, string> {
    const preview: Record<string, string> = {};
    for (const [callId, body] of Object.entries(this.#results)) {
      preview[callId] = body.length > BODY_PREVIEW_CHARS ? ownedPreview(body, BODY_PREVIEW_CHARS) : body;
    }
    return preview;
  }
  /** Releases the live bodies once the turn is committed (#1036): keys are deleted
   *  in place. `setResult` is copy-on-write, so this empties the newest record —
   *  the record handed to history is a private copy (historyResults), and no
   *  stale `view()` reference survives in production (app.tsx builds it per render). */
  dispose(): void { for (const callId of Object.keys(this.#results)) delete this.#results[callId]; }
  setResultsFromMessages(messages: readonly ChatMessage[]): void {
    for (const message of messages) {
      if (message.role === "tool" && message.toolCallId !== undefined) this.setResult(message.toolCallId, message.content);
    }
  }

  view(state: TimelineState, status: TimelineView["status"], expanded?: TimelineView["expanded"]): TimelineView {
    return { state, status, turn: this.turn, results: this.#results, ...(expanded === undefined ? {} : { expanded }) };
  }
}
