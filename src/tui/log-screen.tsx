/**
 * `/log` screen (#514, docs/tui-layout.md §/log): session header (version,
 * provider/model and endpoint) + in-memory log buffer. Memory only — the durable
 * source remains audit/ledger. esc/ctrl+c go back to the conversation.
 */
import { Box, Text, useInput, useWindowSize } from "ink";
import type { ReactElement } from "react";
import { sanitizeLogLine } from "./log";
import type { ThemeColors } from "./theme";
import { listRows, listWindow, clipLine } from "./viewport";

/** Header, subtitle, hint and the up marker; this screen draws no border. */
const LOG_CHROME = 4;

export interface LogScreenProps {
  colors: ThemeColors;
  /** Session header (already sanitized by sessionHeaderLine). */
  header: string;
  /** Buffer lines already sliced by tailLog. */
  lines: readonly string[];
  onClose(): void;
}

export function LogScreen({ colors, header, lines, onClose }: LogScreenProps): ReactElement {
  const { columns, rows } = useWindowSize();
  const content = Math.max(10, columns ?? 80);
  // The tail is what the reader wants; the window keeps the last line in view (#928).
  const visible = listWindow(lines.length, lines.length - 1, listRows(rows, LOG_CHROME));
  useInput((input, key) => {
    if (key.escape || (key.ctrl && (input === "c" || input === "d"))) onClose();
  });
  return (
    <Box flexDirection="column">
      <Text bold>{sanitizeLogLine(header)}</Text>
      <Text dimColor>session log (memory)</Text>
      {lines.length === 0 ? (
        <Text dimColor>empty log</Text>
      ) : (
        <>
          {visible.start > 0 ? <Text dimColor>… {visible.start} above</Text> : null}
          {/* defense in depth (I-03): the buffer is already sanitized, the screen re-sanitizes on render */}
          {lines.slice(visible.start, visible.end).map((line, index) => (
            <Text key={visible.start + index}>{clipLine(sanitizeLogLine(line), content)}</Text>
          ))}
        </>
      )}
      <Text dimColor>esc back</Text>
    </Box>
  );
}
