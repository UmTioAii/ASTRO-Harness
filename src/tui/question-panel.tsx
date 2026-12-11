/**
 * Question panel (#833, Q3): the model asks the user a structured question during a turn.
 * First dynamic block: above the live timeline, below the committed <Static>; its height is
 * priced through `questionPanelRows` so the live body shrinks and nothing above reflows (ADR-0035).
 * Every dynamic string crosses `sanitizePromptText` before it is measured or drawn (I-03).
 * Keys: arrows move, Enter decides, digits 1..N+1 jump, space toggles in multi-select, esc dismisses the whole call, ctrl+c aborts the turn (#910).
 * The `N+1 · other…` free-text slot is appended by the UI, never by the model.
 *
 * The frame is rendered as pure strings with a manual border (like `timeline.ts`), not through
 * Ink's own width model: `❯`, `·` and `…` are double-width under the project's `displayWidth`,
 * so the border and the wrapping are priced with the same functions the cap uses.
 *
 * #912: with a row budget (`maxRows`) the panel windows its content rows with a cursor-following
 * window (`listWindow`), so a long option list never pushes the frame past the viewport; hidden
 * rows are reported by `… N above` / `… N below` marker rows that count toward the budget.
 */
import { Box, Text, useInput } from "ink";
import { useState, type ReactElement } from "react";
import { sanitizePromptText } from "../sanitize-external";
import { clipLine, displayWidth } from "./timeline";
import { listWindow, wrapToRows } from "./viewport";
import type { ThemeColors } from "./theme";

export interface QuestionOption {
  label: string;
  description: string;
}

export interface QuestionPanelQuestion {
  id: string;
  header: string;
  question: string;
  options: readonly QuestionOption[];
  multiple: boolean;
}

export interface QuestionAnswer {
  choice: readonly string[];
  text: string;
}

/** Classified dismissal result (I-19): a graceful stop, never a crash. Owned by the tool (Q4). */
export { QUESTION_DISMISSED } from "../tools/question";

/** Borders + `paddingX={1}` lose 4 columns (same convention as `wrapToRows`). */
function innerWidth(width: number): number {
  return Math.max(1, width - 4);
}

interface PanelState {
  cursor: number;
  selected: readonly number[];
  freeText: string;
  editingOther: boolean;
}

function optionPrefix(index: number, active: boolean, multiple: boolean, chosen: boolean): string {
  const cursor = active ? "❯" : " ";
  const box = multiple ? (chosen ? "[x] " : "[ ] ") : "";
  return `${cursor} ${index + 1} · ${box}`;
}

interface PanelContent {
  rows: string[];
  /** Content-row index the cursor sits on: the option label, the `other…` row or the free-text editor. */
  cursorRow: number;
}

/** Content rows (no borders), wrapped at the inner width; the free-text editor is priced too. */
function panelContent(question: QuestionPanelQuestion, width: number, state: PanelState): PanelContent {
  const inner = innerWidth(width);
  const rows: string[] = [];
  for (const row of wrapToRows(sanitizePromptText(question.question), inner)) rows.push(row);
  rows.push("");
  const optionRow: number[] = [];
  question.options.forEach((option, index) => {
    optionRow.push(rows.length);
    const prefix = optionPrefix(index, index === state.cursor, question.multiple, state.selected.includes(index));
    rows.push(clipLine(prefix + sanitizePromptText(option.label), inner));
    if (option.description.trim() !== "") {
      // Wrap at `inner - 4` BEFORE indenting: a description wrapped at the full inner width and
      // then indented would be clipped back to inner, losing characters and the trailing ellipsis.
      for (const row of wrapToRows(sanitizePromptText(option.description), Math.max(1, inner - 4))) rows.push(`    ${row}`);
    }
  });
  const otherIndex = question.options.length;
  const otherActive = state.cursor === otherIndex;
  const otherRow = rows.length;
  rows.push(clipLine(`${otherActive ? "❯" : " "} ${otherIndex + 1} · other… (type and Enter)`, inner));
  let cursorRow = otherRow;
  if (state.editingOther) {
    rows.push(clipLine(`❯ ${sanitizePromptText(state.freeText)}`, inner));
    cursorRow = rows.length - 1;
  } else if (state.cursor < otherIndex) {
    cursorRow = optionRow[state.cursor]!;
  }
  return { rows, cursorRow };
}

/**
 * #912: cursor-following window over the content rows (`listWindow`, the #928 helper). When the
 * content is taller than `budget`, one marker row per hidden side reports the count and counts
 * toward the budget, so a truncated window is exactly `budget` rows with the cursor row inside.
 */
function windowContentRows(rows: readonly string[], cursorRow: number, budget: number): string[] {
  if (budget <= 0) return [];
  if (rows.length <= budget) return [...rows];
  let win = listWindow(rows.length, cursorRow, budget);
  // Reserve one row per hidden side, keeping at least one content row for the cursor.
  let reserve = (win.start > 0 ? 1 : 0) + (win.end < rows.length ? 1 : 0);
  reserve = Math.min(reserve, Math.max(0, budget - 1));
  if (reserve > 0) win = listWindow(rows.length, cursorRow, Math.max(1, budget - reserve));
  const above = win.start;
  const below = rows.length - win.end;
  const out = [...rows.slice(win.start, win.end)];
  if (above > 0 && out.length < budget) out.unshift(`… ${above} above`);
  if (below > 0 && out.length < budget) out.push(`… ${below} below`);
  return out;
}

/** #910: where the current question sits inside its call — the panel shows the remaining count. */
export interface QuestionProgress {
  /** Zero-based index of the question being answered. */
  index: number;
  /** Total questions in the call. */
  total: number;
}

/** #910: remaining count and exit keys, drawn only when the call context is known. */
function progressLine(progress: QuestionProgress): string {
  return `${progress.total - progress.index} remaining · esc dismiss · ctrl+c abort`;
}

/**
 * Rows the panel draws (ADR-0035): content rows + borders (+ the #910 progress row). #912: with a
 * row budget the panel is windowed, so the priced height is the clamped one — pricing and render agree.
 */
export function questionPanelRows(question: QuestionPanelQuestion, width: number, editingOther = false, progress?: QuestionProgress, maxRows?: number): number {
  const full = panelContent(question, width, { cursor: 0, selected: [], freeText: "", editingOther }).rows.length + 2
    + (progress === undefined ? 0 : 1);
  return maxRows === undefined ? full : Math.min(full, maxRows);
}

/** One bordered content line, right-aligned at exactly `width` display columns. */
function borderLine(content: string, width: number): string {
  const inner = innerWidth(width);
  const clipped = clipLine(content, inner);
  const pad = " ".repeat(Math.max(0, inner - displayWidth(clipped)));
  return `│ ${clipped}${pad} │`;
}

function topBorder(header: string, width: number): string {
  const title = clipLine(` ${sanitizePromptText(header)} `, Math.max(1, width - 5));
  // `╭─` + title + pad + `╮` must total exactly `width` columns (same rule as `bottomBorder`).
  const pad = "─".repeat(Math.max(0, width - 3 - displayWidth(title)));
  return `╭─${title}${pad}╮`;
}

function bottomBorder(width: number): string {
  return `╰${"─".repeat(Math.max(0, width - 2))}╯`;
}

/** The full frame as pure strings, so the snapshot and the width guard see the real render. */
function panelFrame(question: QuestionPanelQuestion, width: number, state: PanelState, progress?: QuestionProgress, maxRows?: number): string[] {
  const content = panelContent(question, width, state);
  const fixed = 2 + (progress === undefined ? 0 : 1);
  // #912: window the content rows to the budget left after the borders and the progress row.
  const rows = maxRows === undefined ? content.rows : windowContentRows(content.rows, content.cursorRow, maxRows - fixed);
  const frame = [
    topBorder(question.header, width),
    ...rows.map((row) => borderLine(row, width)),
    ...(progress === undefined ? [] : [borderLine(progressLine(progress), width)]),
    bottomBorder(width),
  ];
  return maxRows === undefined ? frame : frame.slice(0, Math.max(0, maxRows));
}

export interface QuestionPanelProps {
  question: QuestionPanelQuestion;
  width: number;
  colors: ThemeColors;
  onAnswer(answer: QuestionAnswer): void;
  onDismiss(): void;
  /** #910: remaining count + exit keys; the app always sets it, isolated renders may omit it. */
  progress?: QuestionProgress;
  /** #912: row budget for the whole frame; the panel windows its rows to it and never exceeds it. */
  maxRows?: number;
}

export function QuestionPanel({ question, width, colors, onAnswer, onDismiss, progress, maxRows }: QuestionPanelProps): ReactElement {
  const options = question.options;
  const otherIndex = options.length;
  const [cursor, setCursor] = useState(0);
  const [selected, setSelected] = useState<readonly number[]>([]);
  const [freeText, setFreeText] = useState("");
  const [editingOther, setEditingOther] = useState(false);

  const labelsOf = (indices: readonly number[]): string[] => indices.map((i) => options[i]!.label);

  useInput((value, key) => {
    if (key.escape) { onDismiss(); return; }
    if (key.upArrow) { setCursor((c) => Math.max(0, c - 1)); return; }
    if (key.downArrow) { setCursor((c) => Math.min(otherIndex, c + 1)); return; }

    if (editingOther) {
      if (key.return) {
        onAnswer({ choice: labelsOf(selected), text: sanitizePromptText(freeText) });
        return;
      }
      if (key.backspace || key.delete) { setFreeText((t) => t.slice(0, -1)); return; }
      if (!key.ctrl && !key.meta && value !== undefined) {
        const clean = value.replace(/[\r\n]/g, "");
        if (clean !== "") setFreeText((t) => t + clean);
      }
      return;
    }

    // Digits 1..N+1 jump straight to an option (enumerated choices, not progress counters).
    if (!key.ctrl && !key.meta && value !== undefined && /^[1-9]$/.test(value)) {
      const target = Number.parseInt(value, 10) - 1;
      if (target <= otherIndex) { setCursor(target); return; }
    }

    if (value === " " && question.multiple && cursor < otherIndex) {
      setSelected((current) => current.includes(cursor) ? current.filter((i) => i !== cursor) : [...current, cursor]);
      return;
    }

    if (key.return) {
      if (cursor === otherIndex) { setEditingOther(true); return; }
      if (question.multiple) {
        onAnswer({ choice: labelsOf(selected), text: "" });
      } else {
        onAnswer({ choice: [options[cursor]!.label], text: "" });
      }
      return;
    }
  });

  const frame = panelFrame(question, width, { cursor, selected, freeText, editingOther }, progress, maxRows);
  return (
    <Box flexDirection="column">
      {frame.map((line, index) => (
        <Text key={index} color={index === 0 ? colors.accent : undefined}>{line}</Text>
      ))}
    </Box>
  );
}
