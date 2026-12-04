/**
 * Question panel (#833, Q3): the model asks the user a structured question during a turn.
 * First dynamic block: above the live timeline, below the committed <Static>; its height is
 * priced through `questionPanelRows` so the live body shrinks and nothing above reflows (ADR-0035).
 * Every dynamic string crosses `sanitizePromptText` before it is measured or drawn (I-03).
 * Keys: arrows move, Enter decides, digits 1..N+1 jump, space toggles in multi-select, esc dismisses.
 * The `N+1 · other…` free-text slot is appended by the UI, never by the model.
 */
import { Box, Text, useInput } from "ink";
import { useState, type ReactElement } from "react";
import { sanitizePromptText } from "../sanitize-external";
import { estimateRows } from "./viewport";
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

/** Classified dismissal result (I-19): a graceful stop, never a crash. */
export const QUESTION_DISMISSED = "question_dismissed";

/** Rows the panel draws (ADR-0035): 4 fixed + wrapped question/option/description rows + the other slot. */
export function questionPanelRows(q: QuestionPanelQuestion, width: number): number {
  const columns = Math.max(1, width);
  let rows = 4;
  rows += estimateRows(sanitizePromptText(q.question), columns);
  for (const option of q.options) {
    rows += estimateRows(sanitizePromptText(option.label), columns);
    if (option.description.trim() !== "") rows += estimateRows(sanitizePromptText(option.description), columns);
  }
  rows += 1; // the other slot
  return rows;
}

export interface QuestionPanelProps {
  question: QuestionPanelQuestion;
  width: number;
  colors: ThemeColors;
  onAnswer(answer: QuestionAnswer): void;
  onDismiss(): void;
}

export function QuestionPanel({ question, width, colors, onAnswer, onDismiss }: QuestionPanelProps): ReactElement {
  const options = question.options;
  const otherIndex = options.length; // the N+1 · other… slot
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

  return (
    <Box flexDirection="column" borderStyle="round" borderColor={colors.accent} paddingX={1} width={width}>
      <Text color={colors.accent}>{sanitizePromptText(question.header)}</Text>
      <Text>{sanitizePromptText(question.question)}</Text>
      <Text> </Text>
      {options.map((option, index) => {
        const active = index === cursor;
        const chosen = selected.includes(index);
        return (
          <Box key={index} flexDirection="column">
            <Text color={active ? colors.accent : undefined}>
              {active ? "❯" : " "}{" "}{index + 1} · {question.multiple ? (chosen ? "[x] " : "[ ] ") : ""}{sanitizePromptText(option.label)}
            </Text>
            {option.description.trim() !== "" ? <Text dimColor>{"    "}{sanitizePromptText(option.description)}</Text> : null}
          </Box>
        );
      })}
      <Text color={cursor === otherIndex ? colors.accent : undefined}>
        {cursor === otherIndex ? "❯" : " "}{" "}{otherIndex + 1} · other… (type and Enter)
      </Text>
      {editingOther ? (
        <Text>
          <Text color={colors.accent}>{"❯ "}</Text>
          {freeText}▏
        </Text>
      ) : null}
    </Box>
  );
}
