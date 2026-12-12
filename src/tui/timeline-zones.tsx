/**
 * Ink shell for the pure timeline (#635): the four zones render the strings from
 * `renderTimelineZones`; composition and formatting stay in `timeline.ts`.
 * F4 (#807): in component mode the live answer is drawn by the same `<Markdown>` as the
 * committed answer, inserted before the activity line and capped to the live budget.
 */
import { Box, Text } from "ink";
import type { ReactElement, ReactNode } from "react";
import { renderTimelineZones, type TimelineRowSpan, type TimelineView } from "./timeline";
import { Markdown } from "./markdown";
import type { ThemeColors } from "./theme";

export type TimelineZoneName = "identity" | "timeline" | "composer" | "status";

export interface TimelineZoneProps {
  view: TimelineView;
  width: number;
  zone: TimelineZoneName;
  dimColor?: boolean;
  /** Rows available to this zone; the live body is clipped above it (#726). */
  maxLiveRows?: number;
  /** Theme tokens for the live `<Markdown>` answer (F4). Required in component mode. */
  colors?: ThemeColors;
  /** F4 (#807): render the live answer with `<Markdown>` instead of projected strings. */
  answerAsComponent?: boolean;
}

/** One zone, used by `app.tsx` to place identity, timeline, composer and status. */
export function TimelineZone({ view, width, zone, dimColor, maxLiveRows, colors, answerAsComponent }: TimelineZoneProps): ReactElement {
  const zones = renderTimelineZones(view, width, maxLiveRows, answerAsComponent);
  const zoneLines = zones[zone];
  const answer = zone === "timeline" ? zones.liveAnswer : undefined;
  // #915: row spans are parallel to the timeline zone only; the other zones stay plain.
  const zoneSpans: ReadonlyArray<readonly TimelineRowSpan[]> = zone === "timeline" ? zones.spans : [];
  /** #915: one row as segments — plain gaps plus one colored `<Text>` per span. */
  const segments = (line: string, rowSpans: readonly TimelineRowSpan[] | undefined): ReactNode[] => {
    if (colors === undefined || rowSpans === undefined || rowSpans.length === 0) return [line];
    const out: ReactNode[] = [];
    let cursor = 0;
    rowSpans.forEach((span, index) => {
      if (span.start > cursor) out.push(line.slice(cursor, span.start));
      out.push(<Text key={index} color={colors[span.token]}>{line.slice(span.start, span.end)}</Text>);
      cursor = span.end;
    });
    if (cursor < line.length) out.push(line.slice(cursor));
    return out;
  };
  /**
   * #915: rows carrying spans render per-row segments (F8 reasoning tint included, now a
   * `reasoning` span); each row is its own `<Text>` with the newline as a child, exactly
   * like the joined string the plain path renders.
   */
  const styled = (lines: readonly string[], offset: number): ReactElement => {
    const rows = lines.map((line, index) => ({ line, spans: zoneSpans[offset + index] }));
    if (colors === undefined || rows.every((row) => row.spans === undefined || row.spans.length === 0)) {
      return <Text dimColor={dimColor}>{lines.join("\n")}</Text>;
    }
    return (
      <Text dimColor={dimColor}>
        {rows.map((row, index) => (
          <Text key={index}>
            {[...(index > 0 ? ["\n"] : []), ...segments(row.line, row.spans)]}
          </Text>
        ))}
      </Text>
    );
  };
  if (answer !== undefined && colors !== undefined) {
    // The fixed tail (activity line + trailing blank) is structural: `timeline.ts` reports how
    // many rows it owns, so a prompt containing the activity glyph can never move the answer.
    const tailRows = Math.min(zones.fixedTailRows ?? 0, zoneLines.length);
    const split = zoneLines.length - tailRows;
    const before = zoneLines.slice(0, split);
    const after = zoneLines.slice(split);
    return (
      // alignItems="flex-start": the answer must not stretch to the full width, so its code box
      // keeps the content width it has in the committed `<Static>` path (F4 parity).
      <Box flexDirection="column" alignItems="flex-start">
        {before.length > 0 ? styled(before, 0) : null}
        {answer.hiddenRows > 0 ? <Text dimColor>{`… ${answer.hiddenRows} lines above`}</Text> : null}
        {answer.markdown !== "" ? <Markdown text={answer.markdown} colors={colors} /> : null}
        {after.length > 0 ? styled(after, split) : null}
      </Box>
    );
  }
  return styled(zoneLines, 0);
}
