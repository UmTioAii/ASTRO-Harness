/**
 * Question bridge (#838, Q4): the per-UI broker between the `question` tool and the panel.
 * `ask` pauses the tool until the user answers; the panel resolves the head of the queue and the
 * bridge advances to the next question, so the answers come back in the order they were asked.
 * A dismissal resolves with `QUESTION_DISMISSED_RESULT` and the turn continues (I-19).
 */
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
  subscribe(listener: (pending: PendingQuestion | undefined) => void): void;
  /** Registers the turn listener (turn.ts applies these to the live timeline); returns the unsubscribe. */
  onEvent(listener: (event: QuestionBridgeEvent) => void): () => void;
}

export function createQuestionBridge(): QuestionBridge {
  let pending: { questions: readonly QuestionRequest[]; index: number; answers: QuestionAnswer[] } | undefined;
  let resolveCall: ((answers: QuestionAnswer[]) => void) | undefined;
  let listener: ((pending: PendingQuestion | undefined) => void) | undefined;
  const eventListeners = new Set<(event: QuestionBridgeEvent) => void>();
  const emit = (event: QuestionBridgeEvent): void => {
    for (const fn of eventListeners) fn(event);
  };

  const current = (): PendingQuestion | undefined => {
    if (pending === undefined) return undefined;
    const index = pending.index;
    // One question resolves once: a second Enter delivered before the re-render must not
    // answer the next question with the previous key press.
    let resolved = false;
    return {
      question: pending.questions[index]!,
      index,
      resolve: (answer: QuestionAnswer) => {
        if (pending === undefined || resolved) return;
        resolved = true;
        pending.answers.push(answer);
        emit({ kind: "question.end", question: pending.questions[index]!, answer });
        if (pending.index + 1 < pending.questions.length) {
          pending.index += 1;
          listener?.(current());
          return;
        }
        const answers = pending.answers;
        pending = undefined;
        listener?.(undefined);
        resolveCall?.(answers);
      },
    };
  };

  return {
    ask: (questions) => new Promise<QuestionAnswer[]>((resolve) => {
      pending = { questions, index: 0, answers: [] };
      resolveCall = resolve;
      for (const question of questions) emit({ kind: "question", question });
      listener?.(current());
    }),
    current,
    subscribe: (fn) => {
      listener = fn;
      fn(current());
    },
    onEvent: (fn) => {
      eventListeners.add(fn);
      return () => { eventListeners.delete(fn); };
    },
  };
}
