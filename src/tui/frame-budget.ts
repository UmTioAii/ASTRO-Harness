/** F13 (#897): rows the dynamic chrome leaves for the live area, priced outside the composition. */
import type { ApprovalQuestion } from "./approvals";
import type { PendingQuestion } from "./question-bridge";
import { questionPanelRows } from "./question-panel";
import { toastLine, type Toast } from "./toasts";
import { approvalRows, estimateRows, liveAreaBudget, type Window } from "./viewport";
import { composerChromeRows } from "./composer";

export interface FrameBudgetInput {
  rows: number | undefined;
  width: number;
  input: string;
  busy: boolean;
  suggestions: readonly string[];
  win: Window;
  question?: ApprovalQuestion;
  toasts: readonly Toast[];
  queued: number;
  /** #908: the hidden-history marker is the first live line, so it is priced as chrome. */
  hiddenEntries: number;
  pendingQuestion?: PendingQuestion;
  banner?: string;
}

/** F12 made the footer a single fitted line, so the status line always costs one row. */
export function frameBudget(input: FrameBudgetInput): number {
  return liveAreaBudget(input.rows, {
    composerLines: input.question === undefined
      ? composerChromeRows(input.input, input.busy, input.suggestions, input.win, input.width)
      : approvalRows(input.question.text, input.width, input.question.diff !== undefined),
    statusLines: 1,
    toastLines: input.toasts.reduce((total, toast) => total + estimateRows(toastLine(toast), input.width), 0),
    extraLines: (input.queued > 0 ? estimateRows(`queue: ${input.queued} queued (sent at the end of the turn)`, input.width) : 0)
      + (input.hiddenEntries > 0 ? estimateRows(`… ${input.hiddenEntries} earlier messages`, input.width) : 0)
      + (input.pendingQuestion === undefined ? 0 : questionPanelRows(input.pendingQuestion.question, input.width, true, { index: input.pendingQuestion.index, total: input.pendingQuestion.total }))
      + (input.banner === undefined ? 0 : estimateRows(input.banner, input.width)),
  });
}
