/**
 * Tool `question` (#739, Q1): stub for RED phase.
 *
 * Exports the names the test imports so it compiles; the real implementation
 * lands in the GREEN commit.
 */
export const MAX_HEADER_COLUMNS = 30;
export const MIN_OPTIONS = 2;
export const MAX_OPTIONS = 4;
export const MAX_LABEL_WORDS = 5;
export const QUESTION_INVALID_INPUT = "invalid_input";

export function buildResultText(): string {
  return "";
}

export function createQuestionTool(): never {
  throw new Error("not implemented yet — RED phase");
}
