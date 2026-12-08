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
  const reasoning = new Set(zone === "timeline" ? zones.reasoning : []);
  /** F8 (#870): one Text with the reasoning body tinted, blank rows preserved. */
  const styled = (lines: readonly string[], offset: number): ReactElement => {
    if (colors === undefined || reasoning.size === 0) return <Text dimColor={dimColor}>{lines.join("\n")}</Text>;
    const groups: Array<{ text: string; tinted: boolean }> = [];
    lines.forEach((line, index) => {
      const tinted = reasoning.has(offset + index);
      const last = groups.at(-1);
      if (last !== undefined && last.tinted === tinted) last.text += `\n${line}`;
      else groups.push({ text: line, tinted });
    });
    return (
      <Text dimColor={dimColor}>
        {groups.map((group, index) => (
          <Text key={index} color={group.tinted ? colors.reasoning : undefined}>{`${index > 0 ? "\n" : ""}${group.text}`}</Text>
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
