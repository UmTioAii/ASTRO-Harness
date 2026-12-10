/**
 * Tool `question` (#739, Q1): asks the user structured questions during a turn.
 * Q1 scope: pure schema + input validation + the `question` permission action.
 * No events, no store, no panel (those are Q2-Q4). `execute` validates the
 * input and returns `{ answers: string[][] }` with one empty answer array per
 * question; Q3 fills answers through the panel.
 * I-03: no answer reaches a log, audit or ledger; error messages cite only
 * indices and fields, never question text. I-01: `question` is in the default
 * allowlist and gated by the `question` permission action.
 */
import { redactSecrets, sanitizePromptText } from "../sanitize-external";
import { displayWidth } from "../tui/viewport";
import type { AuditLike, Tool, ToolContext, ToolResult } from "./types";

export const MAX_HEADER_COLUMNS = 30;
export const MIN_OPTIONS = 2;
export const MAX_OPTIONS = 4;
export const MAX_LABEL_WORDS = 5;
export const QUESTION_INVALID_INPUT = "invalid_input";
/** Classified dismissal (I-19): the user pressed esc; the turn continues with an explicit Unanswered. */
export const QUESTION_DISMISSED = "question_dismissed";
/** #910: default bound for one pending `question` call (10 min), enforced by the TUI bridge, not the tool. */
export const DEFAULT_QUESTION_TIMEOUT_MS = 600_000;

interface QuestionOptionInput {
  label: string;
  description: string;
}

interface QuestionInput {
  question: string;
  header?: string;
  options: QuestionOptionInput[];
  multiple?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasUnknownField(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).some((key) => !allowed.includes(key));
}

function countWords(text: string): number {
  return text.trim().split(/\s+/).filter((word) => word.length > 0).length;
}

class QuestionInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QuestionInputError";
  }
}

/**
 * Validates and sanitizes the whole input before any effect: an error changes
 * nothing. Messages cite index and field, never question text (I-03).
 */
function parseQuestions(input: unknown): QuestionInput[] {
  if (!isRecord(input)) {
    throw new QuestionInputError('invalid input: expected object { questions: [...] }');
  }
  if (hasUnknownField(input, ["questions"])) {
    throw new QuestionInputError('invalid input: unknown field (only "questions" is allowed)');
  }
  const raw = input.questions;
  if (!Array.isArray(raw)) {
    throw new QuestionInputError('invalid input: "questions" must be a list');
  }
  if (raw.length === 0) {
    throw new QuestionInputError('invalid input: "questions" must not be empty');
  }

  const questions: QuestionInput[] = [];
  raw.forEach((value, index) => {
    const position = index + 1;
    if (!isRecord(value)) {
      throw new QuestionInputError(`question ${position}: expected object { question, header?, options, multiple? }`);
    }
    if (hasUnknownField(value, ["question", "header", "options", "multiple"])) {
      throw new QuestionInputError(`question ${position}: unknown field`);
    }
    if (typeof value.question !== "string") {
      throw new QuestionInputError(`question ${position}: "question" must be a string`);
    }
    if (value.question.trim().length === 0) {
      throw new QuestionInputError(`question ${position}: "question" must not be empty`);
    }
    if (value.header !== undefined) {
      if (typeof value.header !== "string") {
        throw new QuestionInputError(`question ${position}: "header" must be a string`);
      }
      if (displayWidth(value.header) > MAX_HEADER_COLUMNS) {
        throw new QuestionInputError(`question ${position}: "header" exceeds ${MAX_HEADER_COLUMNS} display columns`);
      }
    }
    const rawOptions = value.options;
    if (!Array.isArray(rawOptions)) {
      throw new QuestionInputError(`question ${position}: "options" must be a list`);
    }
    if (rawOptions.length < MIN_OPTIONS || rawOptions.length > MAX_OPTIONS) {
      throw new QuestionInputError(`question ${position}: "options" must have between ${MIN_OPTIONS} and ${MAX_OPTIONS} entries`);
    }
    rawOptions.forEach((option, optionIndex) => {
      const optionPosition = optionIndex + 1;
      if (!isRecord(option)) {
        throw new QuestionInputError(`question ${position}, option ${optionPosition}: expected object { label, description }`);
      }
      if (hasUnknownField(option, ["label", "description"])) {
        throw new QuestionInputError(`question ${position}, option ${optionPosition}: unknown field`);
      }
      if (typeof option.label !== "string") {
        throw new QuestionInputError(`question ${position}, option ${optionPosition}: "label" must be a string`);
      }
      if (countWords(option.label) > MAX_LABEL_WORDS) {
        throw new QuestionInputError(`question ${position}, option ${optionPosition}: "label" exceeds ${MAX_LABEL_WORDS} words`);
      }
      if (typeof option.description !== "string") {
        throw new QuestionInputError(`question ${position}, option ${optionPosition}: "description" must be a string`);
      }
    });
    if (value.multiple !== undefined && typeof value.multiple !== "boolean") {
      throw new QuestionInputError(`question ${position}: "multiple" must be a boolean`);
    }
    questions.push({
      question: value.question,
      header: value.header,
      options: rawOptions.map((o) => ({ label: o.label, description: o.description })),
      multiple: value.multiple ?? false,
    });
  });
  return questions;
}

/**
 * Pure result text: each question with the chosen label or "Unanswered".
 * No secrets, no raw text — just option labels and the unanswered marker.
 * (Q1: pure function, tested in isolation; Q3 fills answers via the panel.)
 */
export function buildResultText(
  questions: readonly { question: string; options: readonly { label: string }[] }[],
  answers: readonly string[][],
): string {
  const parts = questions.map((q, i) => {
    const chosen = answers[i] ?? [];
    const answer = chosen.length === 0 ? "Unanswered" : chosen.join(", ");
    return `"${q.question}"="${answer}"`;
  });
  return `User has answered your questions: ${parts.join(", ")}. You can now continue with the user's answers in mind.`;
}

export interface QuestionToolDeps {
  audit: AuditLike;
  /** Q4: an interactive asker that pauses the tool until the user answers (the TUI panel). */
  ask?: QuestionAsker;
}

/** One question the panel can render: id, title, full text, options and the multi-select flag. */
export interface QuestionRequest {
  id: string;
  header: string;
  question: string;
  options: readonly { label: string; description: string }[];
  multiple: boolean;
}

/**
 * Q4: pauses the tool and returns the user's chosen labels per question (one array per
 * question, in order). The TUI supplies it through the question bridge; absent, the tool
 * falls back to empty answers (Q1 behavior).
 */
export type QuestionAsker = (questions: readonly QuestionRequest[], ctx: ToolContext) => Promise<readonly (readonly string[])[]>;

export function createQuestionTool(deps: QuestionToolDeps): Tool {
  return {
    manifest: {
      name: "question",
      description:
        "Asks the user structured questions during a turn. Each entry in `questions` " +
        "has `question`, optional `header` (up to 30 display columns), `options` (2–4, label up to 5 words) " +
        "and optional `multiple`. Returns `{ answers: string[][] }` with one array of chosen labels per " +
        "question (empty = unanswered). The panel appends `N+1 · other…` (Q3).",
      parameters: {
        type: "object",
        properties: {
          questions: {
            type: "array",
            minItems: 1,
            description: "One or more questions, answered in order (q0, q1, …).",
            items: {
              type: "object",
              properties: {
                question: { type: "string", description: "The full question, rendered under the title." },
                header: { type: "string", description: `Panel title, up to ${MAX_HEADER_COLUMNS} display columns.` },
                options: {
                  type: "array",
                  minItems: MIN_OPTIONS,
                  maxItems: MAX_OPTIONS,
                  description: `Between ${MIN_OPTIONS} and ${MAX_OPTIONS} options.`,
                  items: {
                    type: "object",
                    properties: {
                      label: { type: "string", description: `Option label, up to ${MAX_LABEL_WORDS} words.` },
                      description: { type: "string", description: "One short line." },
                    },
                    required: ["label", "description"],
                    additionalProperties: false,
                  },
                },
                multiple: { type: "boolean", description: "Turns the field into a multi-select." },
              },
              required: ["question", "options"],
              additionalProperties: false,
            },
          },
        },
        required: ["questions"],
        additionalProperties: false,
      },
      risk: "low",
      permission: "question",
      class: "read_common",
      // Q4: the tool pauses on a human answer; the turn abort signal is the only bound.
      timeoutMs: 0,
      retryable: false,
      idempotent: true,
      sideEffects: "none",
    },
    async execute(input: unknown, ctx: ToolContext): Promise<ToolResult> {
      try {
        const questions = parseQuestions(input);
        if (deps.ask !== undefined) {
          // Q4: pause the tool until the user answers through the panel, then return the pure
          // result text (spec §4). I-03: the answer is sanitized by the standard output path.
          const answers = await deps.ask(
            questions.map((q, index) => ({ id: `q${index}`, header: q.header ?? "Question", question: q.question, options: q.options, multiple: q.multiple ?? false })),
            ctx,
          );
          // I-03: the answer is user text; sanitize it before it reaches the model-facing result text.
          const sanitized = answers.map((a) => a.map((label) => sanitizePromptText(label)));
          const dismissed = sanitized.every((chosen) => chosen.length === 0);
          return {
            output: buildResultText(questions, sanitized),
            ...(dismissed ? { code: QUESTION_DISMISSED } : {}),
          };
        }
        const answers = questions.map(() => [] as string[]);
        // I-03: the answer is tool output, taking the standard sanitized output
        // path; no question text reaches audit/ledger/log.
        return { output: JSON.stringify({ answers }) };
      } catch (error) {
        if (error instanceof QuestionInputError) {
          return { output: `question: ${redactSecrets(error.message)}`, isError: true, code: QUESTION_INVALID_INPUT };
        }
        const message = error instanceof Error ? error.message : String(error);
        return { output: `question: internal failure: ${redactSecrets(message)}`, isError: true };
      }
    },
  };
}
