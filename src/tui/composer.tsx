/** Composer zone (#595): input box, approval takeover, hint and completions. */
import { Box, Text } from "ink";
import type { ReactElement } from "react";
import { sanitizePromptText } from "../sanitize-external";
import { commandDescription, commandGroup } from "./editor";
import { isKittyAnnounced } from "./render-options";
import type { ThemeColors } from "./theme";
import { COMPOSER_ROWS, estimateRows } from "./viewport";

export interface SuggestionStyle {
  color?: string;
  backgroundColor?: string;
  dimColor?: boolean;
}

/** F12 (#895): the selected completion is marked by the surface background, not by color alone. */
export function suggestionStyle(isSelected: boolean, colors: ThemeColors): SuggestionStyle {
  return isSelected ? { color: colors.accent, backgroundColor: colors.surface } : { dimColor: true };
}

/**
 * The hint line under the input box; a busy turn queues instead of sending.
 * #913: the hint reflects what the terminal delivers — `shift+enter` only when the
 * kitty protocol was announced, otherwise `ctrl+j` (legacy 0x0a or kitty CSI 106;5u).
 */
export function composerHint(busy: boolean, kittyAnnounced = isKittyAnnounced()): string {
  const newline = kittyAnnounced ? "shift+enter new line" : "ctrl+j new line";
  return busy ? `  enter queues · ctrl+t thinking · ${newline}` : `  enter sends · ${newline}`;
}

/**
 * Rows the composer really draws (#784): `COMPOSER_ROWS` assumes one input row and one hint
 * row; both wrap at narrow widths (the busy hint is longer), so they are priced with
 * `estimateRows` like the component renders them. The completion window and its two `…`
 * markers are priced the same way. Text inside the box wraps at `width - 4` (borders plus
 * `paddingX`), and the `❯ ` mark costs three more columns on the first input row.
 */
export function composerChromeRows(input: string, busy: boolean, suggestions: readonly string[], win: { start: number; end: number }, width: number): number {
  const boxWidth = Math.max(1, width - 4);
  const inputLines = input.split("\n");
  const inputRows = inputLines.reduce((total, line, index) => {
    // The `❯ ` mark costs three columns on the first row; the inverse cursor adds one more on the last.
    const reserve = (index === 0 ? 3 : 2) + (index === inputLines.length - 1 ? 1 : 0);
    return total + estimateRows(line, Math.max(1, boxWidth - reserve));
  }, 0);
  const hintRows = estimateRows(composerHint(busy), width);
  let rows = COMPOSER_ROWS - 2 + inputRows + hintRows;
  if (win.start > 0) rows += 1;
  for (const item of suggestions.slice(win.start, win.end)) {
    const description = commandDescription(item);
    const group = commandGroup(item);
    // The component draws a two-column prefix (`"> "` or `"  "`), the item, then the dim group and description.
    const suffix = `${group === undefined ? "" : `  ${group}`}${description === undefined ? "" : `  ${description}`}`;
    rows += estimateRows(`${item}${suffix}`, Math.max(1, width - 2));
  }
  if (win.end < suggestions.length) rows += 1;
  return rows;
}

export interface ComposerProps {
  colors: ThemeColors;
  mode: string;
  question?: { text: string; diff?: { path: string; content: string } };
  input: string;
  inputLines: readonly string[];
  composerMark: string;
  busy: boolean;
  suggestions: readonly string[];
  selectedIndex: number;
  win: { start: number; end: number };
}

export function Composer({
  colors, mode, question, input, inputLines, composerMark, busy, suggestions, selectedIndex, win,
}: ComposerProps): ReactElement {
  const visibleSuggestions = suggestions.slice(win.start, win.end);
  return (
    <>
      <Box
        marginTop={1}
        borderStyle="round"
        borderColor={question !== undefined ? colors.warning : mode === "bypass" ? colors.error : colors.accent}
        paddingX={1}
        flexDirection="column"
      >
        {question === undefined
          ? inputLines.map((line, index) => (
              <Box key={index}>
                <Text color={colors.accent}>{index === 0 ? `${composerMark} ` : "  "}</Text>
                <Text>{line}</Text>
                {index === inputLines.length - 1 ? <Text inverse> </Text> : null}
              </Box>
            ))
          : (
            <>
              {/* The question wraps in Ink; clipping it could hide the dangerous tail of a command (#635). */}
              <Text color={colors.warning}>
                {sanitizePromptText(question.text.replace(/\r?\n/g, " "))}
                {question.diff === undefined ? null : " · tab shows diff"}
              </Text>
              {input === ""
                ? <Text dimColor>{"enter answers · ctrl+c cancels"}</Text>
                : (
                  <Text>
                    <Text color={colors.accent}>{"❯ "}</Text>
                    {sanitizePromptText(input)}▏
                  </Text>
                )}
            </>
          )}
      </Box>
      {question === undefined ? <Text dimColor>{composerHint(busy)}</Text> : null}
      {win.start > 0 ? <Text dimColor>  …</Text> : null}
      {visibleSuggestions.map((item, offset) => {
        const index = win.start + offset;
        const isSelected = index === selectedIndex;
        const description = commandDescription(item);
        // #917: the /help group rides as a dim prefix between the command name and the description.
        const group = commandGroup(item);
        return (
          <Text key={item} {...suggestionStyle(isSelected, colors)}>
            {isSelected ? "> " : "  "}{item}
            {group === undefined ? null : <Text dimColor>{`  ${group}`}</Text>}
            {description === undefined ? null : <Text dimColor>{`  ${description}`}</Text>}
          </Text>
        );
      })}
      {win.end < suggestions.length ? <Text dimColor>  …</Text> : null}
    </>
  );
}
