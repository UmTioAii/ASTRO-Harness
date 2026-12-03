/**
 * Ink shell for the pure timeline (#635): the four zones render the strings from
 * `renderTimelineZones`; composition and formatting stay in `timeline.ts`.
 * F4 (#807): in component mode the live answer is drawn by the same `<Markdown>` as the
 * committed answer, inserted before the activity line and capped to the live budget.
 */
import { Box, Text } from "ink";
import type { ReactElement } from "react";
import { renderTimelineZones, type TimelineView } from "./timeline";
import { Markdown } from "./markdown";
import { fitMarkdownToRows, markdownRows } from "./markdown-model";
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
  if (answer !== undefined && colors !== undefined) {
    // The activity line (▸ responding / ▸ thinking) stays after the answer.
    const activityIndex = zoneLines.findIndex((line) => line.includes("▸ responding") || line.includes("▸ thinking"));
    const before = activityIndex === -1 ? zoneLines : zoneLines.slice(0, activityIndex);
    const after = activityIndex === -1 ? [] : zoneLines.slice(activityIndex);
    // Budget left for the answer after the capped strings; one row is kept for the trim marker.
    const budget = maxLiveRows === undefined ? answer.rows : Math.max(1, maxLiveRows - zoneLines.length);
    const needsTrim = answer.rows > budget;
    const answerText = needsTrim ? fitMarkdownToRows(answer.markdown, Math.max(1, budget - 1)) : answer.markdown;
    const trimmed = needsTrim ? Math.max(0, answer.rows - markdownRows(answerText)) : 0;
    return (
      // alignItems="flex-start": the answer must not stretch to the full width, so its code box
      // keeps the content width it has in the committed `<Static>` path (F4 parity).
      <Box flexDirection="column" alignItems="flex-start">
        {before.length > 0 ? <Text dimColor={dimColor}>{before.join("\n")}</Text> : null}
        {needsTrim && trimmed > 0 ? <Text dimColor>{`… ${trimmed} lines above`}</Text> : null}
        <Markdown text={answerText} colors={colors} />
        {after.length > 0 ? <Text dimColor={dimColor}>{after.join("\n")}</Text> : null}
      </Box>
    );
  }
  return <Text dimColor={dimColor}>{zoneLines.join("\n")}</Text>;
}
