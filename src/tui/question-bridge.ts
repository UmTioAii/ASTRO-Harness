/**
 * Question bridge (#838, Q4): the per-UI broker between the `question` tool and the panel.
 * `ask` pauses the tool until the user answers; the panel resolves the head of the queue and the
 * bridge advances to the next question, so the answers come back in the order they were asked.
 * #911: questions open one at a time — `question` is emitted when a question becomes current,
 * never for the whole call at `ask()`.
 * A dismissal resolves with `QUESTION_DISMISSED_RESULT` and the turn continues (I-19).
 * #910: a pending call is bounded (`timeoutMs`) and cancellable; dismissal/timeout audit metadata-only events (I-04).
 * Every dynamic string leaves the bridge sanitized (I-03), before any consumer measures it.
 */
import { sanitizePromptText } from "../sanitize-external";
import { DEFAULT_QUESTION_TIMEOUT_MS, type QuestionRequest } from "../tools/question";
import type { AuditLike } from "../tools/types";

export interface QuestionAnswer {
  choice: readonly string[];
  text: string;
}

/** Classified dismissal result (I-19): a graceful stop, never a crash; the turn continues. */
export const QUESTION_DISMISSED_RESULT: QuestionAnswer = { choice: [], text: "" };

export interface PendingQuestion {
  question: QuestionRequest;
  /** Zero-based index of the question being answered inside the call. */
  index: number;
  /** #910: total questions in the call (the panel shows the remaining count). */
  total: number;
  /** Resolves this question; the bridge advances to the next one or finishes the call. */
  resolve(answer: QuestionAnswer): void;
  /** #910: dismisses the whole call — every unanswered question resolves as dismissed. */
  dismiss(): void;
}

/** Turn-event bridge (#838, #911): `question` when a question becomes current, `question.end` when answered or dismissed. */
export type QuestionBridgeEvent =
  | { kind: "question"; question: QuestionRequest }
  | { kind: "question.end"; question: QuestionRequest; answer: QuestionAnswer };

export interface QuestionBridgeOptions {
  /** Audit `run` for the #910 events (default "tui"). */
  run?: string;
  /** Bound per pending call in ms; default `DEFAULT_QUESTION_TIMEOUT_MS`. */
  timeoutMs?: number;
  /** Audit for `question.dismissed`/`question.timeout` (I-04). */
  audit?: AuditLike;
}

export interface QuestionBridge {
  /** Effective bound per pending call (#910). */
  readonly timeoutMs: number;
  ask(questions: readonly QuestionRequest[]): Promise<QuestionAnswer[]>;
  current(): PendingQuestion | undefined;
  /** Registers the UI listener, called with the pending question (or undefined when idle). */
  subscribe(listener: (pending: PendingQuestion | undefined) => void): () => void;
  /** Registers the turn listener (turn.ts applies these to the live timeline); returns the unsubscribe. */
  onEvent(listener: (event: QuestionBridgeEvent) => void): () => void;
  /** #910: dismisses the pending call, if any; audited `question.dismissed` (I-04). */
  dismiss(): void;
}

/** I-03: the event and the panel see the same sanitized text; `id` stays opaque. */
function sanitizeQuestion(question: QuestionRequest): QuestionRequest {
  return {
    id: question.id,
    header: sanitizePromptText(question.header),
    question: sanitizePromptText(question.question),
    options: question.options.map((option) => ({
      label: sanitizePromptText(option.label),
      description: sanitizePromptText(option.description),
    })),
    multiple: question.multiple,
  };
}

function sanitizeAnswer(answer: QuestionAnswer): QuestionAnswer {
  return { choice: answer.choice.map((label) => sanitizePromptText(label)), text: sanitizePromptText(answer.text) };
}

interface PendingCall {
  questions: readonly QuestionRequest[];
  index: number;
  answers: QuestionAnswer[];
}

export function createQuestionBridge(options: QuestionBridgeOptions = {}): QuestionBridge {
  const timeoutMs = options.timeoutMs ?? DEFAULT_QUESTION_TIMEOUT_MS;
  let pending: PendingCall | undefined;
  let resolveCall: ((answers: QuestionAnswer[]) => void) | undefined;
  let listener: ((pending: PendingQuestion | undefined) => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const eventListeners = new Set<(event: QuestionBridgeEvent) => void>();
  const emit = (event: QuestionBridgeEvent): void => {
    for (const fn of eventListeners) fn(event);
  };

  /** I-04: metadata only — never question text (I-03). */
  const auditEvent = (tipo: "question.dismissed" | "question.timeout", call: PendingCall): void => {
    options.audit?.append({ run: options.run ?? "tui", tipo, payload: { index: call.index, total: call.questions.length, ...(tipo === "question.timeout" ? { timeoutMs } : {}) } });
  };

  const clearTimer = (): void => {
    if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
  };

  /** #910: ends the whole call as dismissed; unanswered questions emit their `question.end` (I-19). */
  const dismissCall = (call: PendingCall, tipo: "question.dismissed" | "question.timeout"): void => {
    if (pending !== call) return;
    clearTimer();
    for (let i = call.index; i < call.questions.length; i++) {
      call.answers.push(QUESTION_DISMISSED_RESULT);
      // #911: a dismissed question still opens (one line) right before it resolves, so every
      // question of the call gets its resolved `→ Unanswered` line in the transcript (I-19).
      const question = sanitizeQuestion(call.questions[i]!);
      emit({ kind: "question", question });
      emit({ kind: "question.end", question, answer: QUESTION_DISMISSED_RESULT });
    }
    const answers = call.answers;
    pending = undefined;
    listener?.(undefined);
    resolveCall?.(answers);
    resolveCall = undefined;
    auditEvent(tipo, call);
  };

  const current = (): PendingQuestion | undefined => {
    const call = pending;
    if (call === undefined) return undefined;
    const index = call.index;
    // One question resolves once: a second Enter delivered before the re-render must not
    // answer the next question with the previous key press. The identity check keeps a
    // stale resolver from a finished call out of the next one.
    let resolved = false;
    return {
      question: sanitizeQuestion(call.questions[index]!),
      index,
      total: call.questions.length,
      resolve: (answer: QuestionAnswer) => {
        if (resolved || pending !== call) return;
        resolved = true;
        // #910: the dismissal constant (reference equality — an empty multi-select Enter is a
        // fresh object) dismisses the WHOLE call.
        if (answer === QUESTION_DISMISSED_RESULT) {
          dismissCall(call, "question.dismissed");
          return;
        }
        const clean = sanitizeAnswer(answer);
        call.answers.push(clean);
        emit({ kind: "question.end", question: sanitizeQuestion(call.questions[index]!), answer: clean });
        if (call.index + 1 < call.questions.length) {
          call.index += 1;
          // #911: the next question becomes current only now, so it emits `question` here.
          emit({ kind: "question", question: sanitizeQuestion(call.questions[call.index]!) });
          listener?.(current());
          return;
        }
        const answers = call.answers;
        clearTimer();
        pending = undefined;
        listener?.(undefined);
        resolveCall?.(answers);
        resolveCall = undefined;
      },
      dismiss: () => dismissCall(call, "question.dismissed"),
    };
  };

  return {
    timeoutMs,
    ask: (questions) => {
      // One live call at a time: a second `ask` while pending would orphan the first promise.
      if (pending !== undefined) return Promise.reject(new Error("question already pending"));
      return new Promise<QuestionAnswer[]>((resolve) => {
        const call: PendingCall = { questions, index: 0, answers: [] };
        pending = call;
        resolveCall = resolve;
        // #910: the bound lives in the bridge, not in the tool manifest (`timeoutMs: 0` there).
        timer = setTimeout(() => dismissCall(call, "question.timeout"), timeoutMs);
        timer.unref(); // a pending question never keeps the process alive alone
        // #911: only the first question is current at `ask()`; the rest open as they are reached.
        emit({ kind: "question", question: sanitizeQuestion(questions[0]!) });
        listener?.(current());
      });
    },
    current,
    subscribe: (fn) => {
      listener = fn;
      fn(current());
      return () => { if (listener === fn) listener = undefined; };
    },
    onEvent: (fn) => {
      eventListeners.add(fn);
      return () => { eventListeners.delete(fn); };
    },
    dismiss: () => {
      if (pending !== undefined) dismissCall(pending, "question.dismissed");
    },
  };
}
