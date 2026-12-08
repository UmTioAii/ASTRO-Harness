/**
 * `/log` screen (#514, docs/tui-layout.md §/log): session header (version,
 * provider/model and endpoint) + in-memory log buffer. Memory only — the durable
 * source remains audit/ledger. esc/ctrl+c go back to the conversation.
 */
import { Box, Text, useInput } from "ink";
import type { ReactElement } from "react";
import { sanitizeLogLine } from "./log";
import type { ThemeColors } from "./theme";

export interface LogScreenProps {
  colors: ThemeColors;
  /** Session header (already sanitized by sessionHeaderLine). */
  header: string;
  /** Buffer lines already sliced by tailLog. */
  lines: readonly string[];
  onClose(): void;
}

export function LogScreen({ colors, header, lines, onClose }: LogScreenProps): ReactElement {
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
        // defense in depth (I-03): the buffer is already sanitized, the screen re-sanitizes on render
        lines.map((line, index) => <Text key={index}>{sanitizeLogLine(line)}</Text>)
      )}
      <Text dimColor>esc back</Text>
    </Box>
  );
}
