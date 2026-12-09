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
