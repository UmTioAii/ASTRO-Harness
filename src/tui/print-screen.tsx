/** Read-only pager for a committed entry (#928): the full text, capped to the viewport. */
import { Box, Text, useInput, useWindowSize } from "ink";
import { useState, type ReactElement } from "react";
import type { ThemeColors } from "./theme";
import { listRows, listWindow } from "./viewport";

export interface PrintScreenProps {
  title: string;
  lines: readonly string[];
  colors: ThemeColors;
  onClose(): void;
}

/** Border, title, position line and scrolling hint. */
const PRINT_CHROME = 6;

export function PrintScreen({ title, lines, colors, onClose }: PrintScreenProps): ReactElement {
  const { rows } = useWindowSize();
  const [offset, setOffset] = useState(0);
  const max = listRows(rows, PRINT_CHROME);
  const last = Math.max(0, lines.length - 1);
  const visible = listWindow(lines.length, offset, max);
  const move = (next: number): void => setOffset(Math.max(0, Math.min(last, next)));
  useInput((input, key) => {
    if (key.escape || (key.ctrl && (input === "c" || input === "d"))) onClose();
    else if (key.upArrow || input === "k") move(offset - 1);
    else if (key.downArrow || input === "j") move(offset + 1);
    else if (key.pageUp) move(offset - max);
    else if (key.pageDown) move(offset + max);
    else if (input === "g") move(0);
    else if (input === "G") move(last);
  });
  const position = `${visible.start + 1}-${visible.end} / ${lines.length}`;
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={colors.accent} paddingX={1}>
      <Text bold color={colors.accent}>{title}</Text>
      {visible.start > 0 ? <Text dimColor>… {visible.start} above</Text> : null}
      {lines.slice(visible.start, visible.end).map((line, index) => (
        <Text key={visible.start + index}>{line}</Text>
      ))}
      {visible.end < lines.length ? <Text dimColor>… {lines.length - visible.end} below</Text> : null}
      <Text dimColor>{position} · ↑↓/j/k scroll · g/G top/bottom · esc back</Text>
    </Box>
  );
}
