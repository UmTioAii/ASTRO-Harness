/**
 * History window of the TUI (#64): Ink's `<Static>` is append-only, so with long
 * sessions the entries array grows unbounded. The visible window is limited and
 * the rest becomes a "… N earlier messages" marker.
 */

/** History entries kept visible by default (reasonable for 80x24). */
export const HISTORY_LIMIT = 200;

/** #908: entries hidden behind the `… N earlier messages` marker. */
export function hiddenCount(total: number, limit: number): number {
  return Math.max(0, total - limit);
}
