/** One history entry, rendered from the store shape (#480, #595, #635). */
import { Box, Text, useWindowSize } from "ink";
import type { ReactElement } from "react";
import type { SessionSnapshot } from "../chat/agent-session";
import { redactSecrets, sanitizeBlockText, sanitizeOneLine } from "../sanitize-external";
import type { Entry } from "./commands";
import { Markdown } from "./markdown";
import type { ThemeColors } from "./theme";
import type { TimelineView } from "./timeline";
import { estimateRows } from "./viewport";
import { renderTimelineZones, TOOL_BODY_ROWS } from "./timeline";
import { TimelineZone } from "./timeline-zones";

export interface Status {
  model: string;
  tokensIn: number;
  tokensOut: number;
  costUsd: number | null;
}

export function statusOf(snapshot: SessionSnapshot): Status {
  return {
    model: snapshot.model,
    tokensIn: snapshot.tokensIn,
    tokensOut: snapshot.tokensOut,
    costUsd: snapshot.costUsd,
  };
}

/** Error text always leaves through the redactor (I-03). */
export function messageOf(error: unknown): string {
  return redactSecrets(error instanceof Error ? error.message : String(error));
}

/**
 * F7 (#849): the `!cmd` body keeps the last `TOOL_BODY_ROWS` rows behind one cut marker;
 * `ctrl+o` or `verbosity: full` shows the whole output. A trailing newline is not a row.
 */
export function shellBodyLines(
  text: string,
  expanded?: TimelineView["expanded"],
  verbosity?: TimelineView["verbosity"],
): readonly string[] {
  const lines = sanitizeBlockText(text).split("\n");
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  if (expanded?.tools === true || verbosity === "full" || lines.length <= TOOL_BODY_ROWS) return lines;
  return [`… ${lines.length - TOOL_BODY_ROWS} lines above`, ...lines.slice(-TOOL_BODY_ROWS)];
}

/** One-line shell header field: controls and secrets removed, whitespace collapsed (I-03). */
function headerField(text: string): string {
  return sanitizeOneLine(text);
}

/**
 * Text an entry draws in `<Static>` (#726): at the same width short rows match what `EntryLine`
 * prints; a wrapped header may reserve one extra row (conservative, never under). No production
 * caller prices committed rows today; this is the model the parity tests use. A timeline entry is
 * a whole turn, so its text is the timeline zone the pure renderer emits for it — the zone
 * `EntryLine` mounts, without the composer and status lines.
 */
export function entryTextOf(
  entry: Entry,
  expanded?: TimelineView["expanded"],
  verbosity?: TimelineView["verbosity"],
  width = 80,
): string {
  if (entry.kind === "timeline" && entry.timeline !== undefined) {
    const view = {
      state: { kind: "done" as const },
      status: { model: "", mode: "" },
      turn: entry.timeline,
      ...(entry.results === undefined ? {} : { results: entry.results }),
      ...(expanded === undefined ? {} : { expanded }),
      ...(verbosity === undefined ? {} : { verbosity }),
    };
    return renderTimelineZones(view, width).timeline.join("\n");
  }
  if (entry.kind === "user") return `▌ ${entry.text}`;
  if (entry.kind === "assistant") return entry.text;
  if (entry.kind === "error") return entry.text;
  if (entry.kind === "shell") {
    const meta = entry.shell;
    const command = headerField(meta?.command ?? "");
    // `EntryLine` draws the command and its metadata in one Text; price the same row.
    const metaText = meta === undefined ? "" : `  ·  cwd: ${headerField(meta.cwd)} · exit: ${headerField(meta.exitLabel)}`;
    const body = shellBodyLines(entry.text, expanded, verbosity);
    // An empty body draws no row in Ink; the two empty strings below stand for the box borders.
    const bodyRows = body.length === 1 && body[0] === "" ? [] : body;
    return ["", `$ ${command}${metaText}`, ...bodyRows, ""].join("\n");
  }
  if (entry.kind === "info") return entry.text;
  return "";
}

/**
 * Rows an entry draws in `<Static>` (#726): bordered content (the shell block, a fenced code
 * block inside markdown) is measured at `width - 4`, the content width of a box with
 * `borderStyle` and `paddingX={1}`, exactly as the app prices its own boxes.
 */
export function entryRows(entry: Entry, width: number, expanded?: TimelineView["expanded"], verbosity?: TimelineView["verbosity"]): number {
  const bordered = entry.kind === "shell" || entry.kind === "assistant";
  return estimateRows(entryTextOf(entry, expanded, verbosity, width), bordered ? width - 4 : width);
}

export function EntryLine({
  entry,
  colors,
  expanded,
  verbosity,
}: {
  entry: Entry;
  colors: ThemeColors;
  expanded?: TimelineView["expanded"];
  verbosity?: TimelineView["verbosity"];
}): ReactElement {
  const { columns } = useWindowSize();
  const width = columns !== undefined && columns > 0 ? columns : 80;
  if (entry.kind === "timeline" && entry.timeline !== undefined) {
    const view = {
      state: { kind: "done" as const },
      status: { model: "", mode: "" },
      turn: entry.timeline,
      ...(entry.results === undefined ? {} : { results: entry.results }),
      ...(expanded === undefined ? {} : { expanded }),
      ...(verbosity === undefined ? {} : { verbosity }),
    };
    return <TimelineZone view={view} width={width} zone="timeline" colors={colors} />;
  }
  if (entry.kind === "user") return (
    <Text>
      <Text color={colors.userBar}>{"▌ "}</Text>
      <Text bold>{entry.text}</Text>
    </Text>
  );
  if (entry.kind === "assistant") return <Markdown text={entry.text} colors={colors} />;
  if (entry.kind === "error") return <Text color={colors.error}>{entry.text}</Text>;
  if (entry.kind === "shell") {
    // Shell block (#560): header with command/cwd/exit and the body with the output.
    const meta = entry.shell;
    const tone = meta?.isError === true ? colors.error : colors.accent;
    const command = headerField(meta?.command ?? "");
    return (
      <Box flexDirection="column" borderStyle="round" borderColor={tone} paddingX={1}>
        <Text color={tone}>
          {"$ "}{command}
          {meta === undefined ? null : <Text dimColor>{`  ·  cwd: ${headerField(meta.cwd)} · exit: ${headerField(meta.exitLabel)}`}</Text>}
        </Text>
        <Text color={meta?.isError === true ? colors.error : undefined}>{shellBodyLines(entry.text, expanded, verbosity).join("\n")}</Text>
      </Box>
    );
  }
  return <Text dimColor>{entry.text}</Text>;
}
