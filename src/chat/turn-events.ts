/** Live turn events (#600): a causal, sanitized stream; the observer never changes the outcome. */
import { sanitizeBlockText, sanitizePromptText, secretHoldbackIndex } from "../sanitize-external";

export interface TurnUsage {
  inputTokens: number;
  outputTokens: number;
}

export type TurnStatus = "done" | "failed" | "cancelled";

export type TurnEvent =
  | { kind: "round.start"; turnId: string; roundIndex: number; at: string }
  | { kind: "reasoning"; turnId: string; text: string; at: string }
  | { kind: "reasoning.delta"; turnId: string; text: string; at: string }
  | { kind: "answer.delta"; turnId: string; text: string; at: string }
  | { kind: "tool.start"; turnId: string; callId: string; name: string; arguments: string; at: string }
  | { kind: "tool.end"; turnId: string; callId: string; isError: boolean; durationMs: number; resultKey: string; at: string }
  | { kind: "question"; turnId: string; id: string; header: string; question: string; options: readonly { label: string; description: string }[]; multiple: boolean; at: string }
  | { kind: "question.end"; turnId: string; id: string; answer: readonly string[]; at: string }
  | { kind: "turn.end"; turnId: string; status: TurnStatus; usage: TurnUsage; at: string };

export type TurnObserver = (event: TurnEvent) => void | Promise<void>;

/** Cap of `tool.start.arguments`: an event is a signal, not a transport. */
export const MAX_TURN_ARGUMENT_CHARS = 2048;

/**
 * Cap of a reasoning block: a chain of thought is rendered, not shipped, so a
 * multi-megabyte block is cut with a marker instead of being retained whole.
 */
export const MAX_REASONING_CHARS = 16_000;

/**
 * Cap of the live answer stream: the committed answer is stored by the session, so the
 * event stream only needs enough tail to render while the turn is running.
 */
export const MAX_ANSWER_CHARS = 64_000;

/** Sanitiza e limita os argumentos antes de qualquer observador (I-03). */
export function sanitizeTurnArguments(argumentsJson: string): string {
  const chars = Array.from(sanitizePromptText(argumentsJson));
  if (chars.length <= MAX_TURN_ARGUMENT_CHARS) return chars.join("");
  return `${chars.slice(0, MAX_TURN_ARGUMENT_CHARS - 1).join("")}…`;
}

/**
 * Reasoning is a block: the shared block pipeline redacts the whole text first
 * (a PEM spans lines), then sanitizes each line so the renderer keeps its
 * breaks and indentation (I-03). Oversized blocks are cut with a marker.
 */
export function sanitizeReasoningText(text: string): string {
  const clean = sanitizeBlockText(text);
  const chars = Array.from(clean);
  if (chars.length <= MAX_REASONING_CHARS) return clean;
  return `${chars.slice(0, MAX_REASONING_CHARS - 1).join("")}…`;
}

/** Consome a rejeição de um observador async: o turno nunca depende dele (I-19). */
function settle(value: unknown): void {
  if (value === null || typeof value !== "object") return;
  if (typeof (value as { then?: unknown }).then === "function") {
    void Promise.resolve(value).catch(() => {});
  }
}

export interface TurnEventStreamOptions {
  turnId: string;
  observer?: TurnObserver;
  /** Injectable clock for duration and timestamps in tests. */
  now?: () => number;
}

type PendingEnd = { isError: boolean; resultKey: string; durationMs?: number };

/** Orders one turn causally; `turn.end` fails every entry still running. */
export class TurnEventStream {
  readonly #turnId: string;
  readonly #observer: TurnObserver | undefined;
  readonly #now: () => number;
  #open = new Map<string, number>();
  #earlyEnds = new Map<string, PendingEnd>();
  #closed = false;
  #reasoningRaw = "";
  #reasoningEmitted = "";
  #reasoningCapped = false;
  #answerRaw = "";
  #answerEmitted = "";
  #answerCapped = false;

  constructor(opts: TurnEventStreamOptions) {
    this.#turnId = opts.turnId;
    this.#observer = opts.observer;
    this.#now = opts.now ?? Date.now;
  }

  roundStart(roundIndex: number): void {
    // A new completion starts a fresh reasoning buffer (#679).
    this.#reasoningRaw = "";
    this.#reasoningEmitted = "";
    this.#reasoningCapped = false;
    // The answer restarts too: one live answer per completion (#729).
    this.#answerRaw = "";
    this.#answerEmitted = "";
    this.#answerCapped = false;
    if (this.#closed || this.#observer === undefined) return;
    this.#deliver({ kind: "round.start", turnId: this.#turnId, roundIndex, at: this.#at() });
  }

  /** One sanitized block per provider completion; an absent or empty text emits nothing. */
  reasoning(text: string): void {
    if (this.#closed || this.#observer === undefined) return;
    const clean = sanitizeReasoningText(text);
    if (clean.trim() === "") return;
    this.#deliver({ kind: "reasoning", turnId: this.#turnId, text: clean, at: this.#at() });
  }

  /**
   * Live reasoning chunk (#679): the raw buffer is sanitized as a whole (a secret
   * may span chunks) and only the new sanitized tail is emitted, holding back any
   * tail that could still grow into a secret (`secretHoldbackIndex`, I-03).
   */
  reasoningDelta(raw: string): void {
    if (this.#closed || this.#observer === undefined || this.#reasoningCapped) return;
    // Bound memory without inventing a cap boundary inside a possible secret:
    // the raw buffer freezes at 2x the cap and the sanitized/emitted side is
    // capped below, after whole-buffer redaction (I-03).
    const rawChars = Array.from(this.#reasoningRaw);
    const rawRoom = MAX_REASONING_CHARS * 2 - rawChars.length;
    if (rawRoom > 0) this.#reasoningRaw += Array.from(raw).slice(0, rawRoom).join("");
    const clean = sanitizeBlockText(this.#reasoningRaw);
    if (clean.trim() === "") return;
    const emittable = clean.slice(0, secretHoldbackIndex(clean));
    // The emitted prefix is always a prefix of the sanitized buffer; if the
    // invariant ever broke (redaction rewrote earlier text), skip instead of
    // re-emitting or leaking.
    if (!emittable.startsWith(this.#reasoningEmitted)) return;
    const remaining = emittable.slice(this.#reasoningEmitted.length);
    if (remaining === "") return;
    const emittedChars = Array.from(this.#reasoningEmitted);
    const emitRoom = MAX_REASONING_CHARS - emittedChars.length;
    if (emitRoom <= 0) {
      this.#reasoningCapped = true;
      return;
    }
    const remainingChars = Array.from(remaining);
    let tail: string;
    if (remainingChars.length >= emitRoom) {
      tail = `${remainingChars.slice(0, emitRoom - 1).join("")}…`;
      this.#reasoningCapped = true;
    } else {
      tail = remaining;
    }
    this.#reasoningEmitted += tail;
    this.#deliver({ kind: "reasoning.delta", turnId: this.#turnId, text: tail, at: this.#at() });
  }

  /**
   * Live answer chunk (#729): the raw buffer is sanitized as a whole and only the new
   * sanitized tail is emitted, holding back any tail that could still grow into a secret
   * (`secretHoldbackIndex`, I-03). Same contract as `reasoningDelta`, so the streaming
   * answer never appears twice: the timeline is its only renderer.
   */
  answerDelta(raw: string): void {
    if (this.#closed || this.#observer === undefined || this.#answerCapped) return;
    const rawChars = Array.from(this.#answerRaw);
    const rawRoom = MAX_ANSWER_CHARS * 2 - rawChars.length;
    if (rawRoom > 0) this.#answerRaw += Array.from(raw).slice(0, rawRoom).join("");
    const clean = sanitizeBlockText(this.#answerRaw);
    if (clean.trim() === "") return;
    const emittable = clean.slice(0, secretHoldbackIndex(clean));
    // The emitted prefix is always a prefix of the sanitized buffer; if redaction ever
    // rewrote earlier text, skip instead of re-emitting or leaking.
    if (!emittable.startsWith(this.#answerEmitted)) return;
    const remaining = emittable.slice(this.#answerEmitted.length);
    if (remaining === "") return;
    const emittedChars = Array.from(this.#answerEmitted);
    const emitRoom = MAX_ANSWER_CHARS - emittedChars.length;
    if (emitRoom <= 0) {
      this.#answerCapped = true;
      return;
    }
    const remainingChars = Array.from(remaining);
    let tail: string;
    if (remainingChars.length >= emitRoom) {
      tail = `${remainingChars.slice(0, emitRoom - 1).join("")}…`;
      this.#answerCapped = true;
    } else {
      tail = remaining;
    }
    this.#answerEmitted += tail;
    this.#deliver({ kind: "answer.delta", turnId: this.#turnId, text: tail, at: this.#at() });
  }

  toolStart(callId: string, name: string, argumentsJson: string): void {
    if (this.#closed || this.#observer === undefined) return;
    this.#open.set(callId, this.#now());
    this.#deliver({
      kind: "tool.start", turnId: this.#turnId, callId,
      name, arguments: sanitizeTurnArguments(argumentsJson), at: this.#at(),
    });
    const early = this.#earlyEnds.get(callId);
    if (early === undefined) return;
    this.#earlyEnds.delete(callId);
    this.#finish(callId, early);
  }

  toolEnd(callId: string, isError: boolean, resultKey: string, durationMs?: number): void {
    if (this.#closed || this.#observer === undefined) return;
    const end: PendingEnd = { isError, resultKey, ...(durationMs === undefined ? {} : { durationMs }) };
    if (!this.#open.has(callId)) {
      this.#earlyEnds.set(callId, end);
      return;
    }
    this.#finish(callId, end);
  }

  /** A pending question the model asked the user during this turn (#823, Q2). */
  question(
    id: string,
    header: string,
    question: string,
    options: readonly { label: string; description: string }[],
    multiple: boolean,
  ): void {
    if (this.#closed || this.#observer === undefined) return;
    // I-03: sanitize before delivery; options carry user-facing text too.
    this.#deliver({
      kind: "question",
      turnId: this.#turnId,
      id,
      header: sanitizePromptText(header),
      question: sanitizePromptText(question),
      options: options.map((o) => ({ label: sanitizePromptText(o.label), description: sanitizePromptText(o.description) })),
      multiple,
      at: this.#at(),
    });
  }

  /** The user's chosen labels for a pending question (#823, Q2). */
  questionEnd(id: string, answer: readonly string[]): void {
    if (this.#closed || this.#observer === undefined) return;
    // I-03: the answer is user text (Q3 adds the free-text slot), so it is sanitized
    // before delivery like every other dynamic string in the stream.
    this.#deliver({ kind: "question.end", turnId: this.#turnId, id, answer: answer.map(sanitizePromptText), at: this.#at() });
  }

  turnEnd(status: TurnStatus, usage: TurnUsage): void {
    if (this.#closed || this.#observer === undefined) return;
    for (const callId of [...this.#open.keys()]) this.#finish(callId, { isError: true, resultKey: "" });
    // An end whose start never arrived has no line to fail; drop the buffer.
    this.#earlyEnds.clear();
    this.#deliver({ kind: "turn.end", turnId: this.#turnId, status, usage, at: this.#at() });
    this.#closed = true;
  }

  #finish(callId: string, end: PendingEnd): void {
    const startedAt = this.#open.get(callId);
    this.#open.delete(callId);
    if (startedAt === undefined) return;
    this.#deliver({
      kind: "tool.end", turnId: this.#turnId, callId, isError: end.isError,
      durationMs: end.durationMs ?? Math.max(0, this.#now() - startedAt),
      resultKey: end.resultKey, at: this.#at(),
    });
  }

  #deliver(event: TurnEvent): void {
    if (this.#observer === undefined) return;
    try {
      settle(this.#observer(event));
    } catch {
      // An observer error never changes the turn outcome (#600).
    }
  }

  #at(): string {
    return new Date(this.#now()).toISOString();
  }
}
