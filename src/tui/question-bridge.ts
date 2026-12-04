/**
 * Question bridge (#838, Q4): the per-UI broker between the `question` tool and the panel.
 * `ask` pauses the tool until the user answers; the panel resolves the head of the queue and the
 * bridge advances to the next question, so the answers come back in the order they were asked.
 * A dismissal resolves with `QUESTION_DISMISSED_RESULT` and the turn continues (I-19).
 * Every dynamic string leaves the bridge sanitized (I-03), before any consumer measures it.
 */
import { sanitizePromptText } from "../sanitize-external";
import type { QuestionRequest } from "../tools/question";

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
  /** Resolves this question; the bridge advances to the next one or finishes the call. */
  resolve(answer: QuestionAnswer): void;
}

/** Turn-event bridge (#838): `question` when asked, `question.end` when answered or dismissed. */
export type QuestionBridgeEvent =
  | { kind: "question"; question: QuestionRequest }
  | { kind: "question.end"; question: QuestionRequest; answer: QuestionAnswer };

export interface QuestionBridge {
  ask(questions: readonly QuestionRequest[]): Promise<QuestionAnswer[]>;
  current(): PendingQuestion | undefined;
  /** Registers the UI listener, called with the pending question (or undefined when idle). */
  subscribe(listener: (pending: PendingQuestion | undefined) => void): () => void;
  /** Registers the turn listener (turn.ts applies these to the live timeline); returns the unsubscribe. */
  onEvent(listener: (event: QuestionBridgeEvent) => void): () => void;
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

export function createQuestionBridge(): QuestionBridge {
  let pending: PendingCall | undefined;
  let resolveCall: ((answers: QuestionAnswer[]) => void) | undefined;
  let listener: ((pending: PendingQuestion | undefined) => void) | undefined;
  const eventListeners = new Set<(event: QuestionBridgeEvent) => void>();
  const emit = (event: QuestionBridgeEvent): void => {
    for (const fn of eventListeners) fn(event);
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
      resolve: (answer: QuestionAnswer) => {
        if (resolved || pending !== call) return;
        resolved = true;
        const clean = sanitizeAnswer(answer);
        call.answers.push(clean);
        emit({ kind: "question.end", question: sanitizeQuestion(call.questions[index]!), answer: clean });
        if (call.index + 1 < call.questions.length) {
          call.index += 1;
          listener?.(current());
          return;
        }
        const answers = call.answers;
        pending = undefined;
        listener?.(undefined);
        resolveCall?.(answers);
        resolveCall = undefined;
      },
    };
  };

  return {
    ask: (questions) => {
      // One live call at a time: a second `ask` while pending would orphan the first promise.
      if (pending !== undefined) return Promise.reject(new Error("question already pending"));
      return new Promise<QuestionAnswer[]>((resolve) => {
        pending = { questions, index: 0, answers: [] };
        resolveCall = resolve;
        for (const question of questions) emit({ kind: "question", question: sanitizeQuestion(question) });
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
  };
}
