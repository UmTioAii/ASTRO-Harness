/** F13 (#897): one-second tick for the live turn; a new turn restarts the price. */
import { useEffect, useState } from "react";

/**
 * The activity line prices the pre-answer phase (#729): the renderer holds no clock, so the
 * app ticks once a second while a turn is live. Adjusting the state during render, not inside
 * an effect, keeps the first frame of the turn correct (an effect runs after that frame has
 * already committed, flashing the previous turn's seconds).
 */
export function useTurnClock(busy: boolean, liveTimeline: unknown): number {
  const [clockTick, setClockTick] = useState(0);
  const [pricedTurn, setPricedTurn] = useState<unknown>(undefined);
  if (busy && liveTimeline !== undefined && pricedTurn !== liveTimeline) {
    setPricedTurn(liveTimeline);
    setClockTick(0);
  }
  useEffect(() => {
    if (!busy) return;
    const id = setInterval(() => setClockTick((tick) => tick + 1), 1000);
    return () => clearInterval(id);
  }, [busy]);
  return clockTick;
}

/** #916: braille spinner frames for the activity line, one every ~80 ms while busy. */
export const SPINNER_FRAMES: readonly string[] = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
export const SPINNER_INTERVAL_MS = 80;
/** The activity glyph outside a TTY and under `minimal` verbosity (#916). */
export const STATIC_ACTIVITY_GLYPH = "▸";

/** Frame `n` of the spinner, wrapped into the frame table. */
export function spinnerGlyph(frame: number): string {
  const length = SPINNER_FRAMES.length;
  return SPINNER_FRAMES[((frame % length) + length) % length]!;
}

/**
 * #916: the activity-line glyph. The braille spinner animates only on a TTY and
 * outside `minimal`; every other case keeps the static glyph.
 */
export function activityGlyphFor(options: { tty: boolean; verbosity: string; frame: number }): string {
  if (!options.tty || options.verbosity === "minimal") return STATIC_ACTIVITY_GLYPH;
  return spinnerGlyph(options.frame);
}

/** #916: 80 ms frame clock for the spinner; ticks only while busy, restarts on each turn. */
export function useSpinnerClock(busy: boolean): number {
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    if (!busy) return;
    setFrame(0);
    const id = setInterval(() => setFrame((current) => current + 1), SPINNER_INTERVAL_MS);
    return () => clearInterval(id);
  }, [busy]);
  return frame;
}
