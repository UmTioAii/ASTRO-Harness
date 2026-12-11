/** Read-only pager for a committed entry (#928): the full text, capped to the viewport. */
import { Box, Text, useInput, useWindowSize } from "ink";
import { useState, type ReactElement } from "react";
import type { ThemeColors } from "./theme";
import { listRows, clipLine } from "./viewport";

export interface PrintScreenProps {
  title: string;
  lines: readonly string[];
  colors: ThemeColors;
  onClose(): void;
}

/** Border, title, position line and scrolling hint. */
const PRINT_CHROME = 6;

export function PrintScreen({ title, lines, colors, onClose }: PrintScreenProps): ReactElement {
  const { columns, rows } = useWindowSize();
  const [offset, setOffset] = useState(0);
  const max = listRows(rows, PRINT_CHROME, { cap: 100 });
  const content = Math.max(10, (columns ?? 80) - 4);
  const lastStart = Math.max(0, lines.length - max);
  const start = Math.max(0, Math.min(offset, lastStart));
  const end = Math.min(lines.length, start + max);
  const move = (next: number): void => setOffset(Math.max(0, Math.min(lastStart, next)));
  useInput((input, key) => {
    if (key.escape || (key.ctrl && (input === "c" || input === "d"))) onClose();
    else if (key.upArrow || input === "k") move(start - 1);
    else if (key.downArrow || input === "j") move(start + 1);
    else if (key.pageUp) move(start - max);
    else if (key.pageDown) move(start + max);
    else if (input === "g") move(0);
    else if (input === "G") move(lastStart);
  });
  const position = lines.length === 0 ? "0 / 0" : `${start + 1}-${end} / ${lines.length}`;
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={colors.accent} paddingX={1}>
      <Text bold color={colors.accent}>{title}</Text>
      {start > 0 ? <Text dimColor>… {start} above</Text> : null}
      {lines.slice(start, end).map((line, index) => (
        <Text key={start + index}>{clipLine(line, content)}</Text>
      ))}
      {end < lines.length ? <Text dimColor>… {lines.length - end} below</Text> : null}
      <Text dimColor>{clipLine(`${position} · ↑↓/j/k scroll · g/G top/bottom · esc back`, content)}</Text>
    </Box>
  );
}
