/**
 * Ink shell for the pure timeline (#635): the four zones render the strings from
 * `renderTimelineZones`; composition and formatting stay in `timeline.ts`.
 */
import { Text } from "ink";
import type { ReactElement } from "react";
import { renderTimelineZones, type TimelineView } from "./timeline";

export type TimelineZoneName = keyof ReturnType<typeof renderTimelineZones>;

export interface TimelineZoneProps {
  view: TimelineView;
  width: number;
  zone: TimelineZoneName;
  dimColor?: boolean;
  /** Rows available to this zone; the live body is clipped above it (#726). */
  maxLiveRows?: number;
}

/** One zone, used by `app.tsx` to place identity, timeline, composer and status. */
export function TimelineZone({ view, width, zone, dimColor, maxLiveRows }: TimelineZoneProps): ReactElement {
  const zoneLines = renderTimelineZones(view, width, maxLiveRows)[zone];
  return <Text dimColor={dimColor}>{zoneLines.join("\n")}</Text>;
}
