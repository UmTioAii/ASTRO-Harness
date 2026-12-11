/**
 * History window of the TUI (#64): Ink's `<Static>` is append-only, so with long
 * sessions the entries array grows unbounded. The visible window is limited and
 * the rest becomes a "… N earlier messages" marker.
 */

/** History entries kept visible by default (reasonable for 80x24). */
export const HISTORY_LIMIT = 200;

/**
 * Returns only the final window of `items` with `limit` elements.
 * limit <= 0 returns empty; if the limit is not exceeded, returns everything.
 */
export function visibleWindow<T>(items: readonly T[], limit: number): T[] {
  if (limit <= 0) return [];
  if (items.length <= limit) return [...items];
  return items.slice(items.length - limit);
}

/** #908: entries hidden behind the `… N earlier messages` marker. */
export function hiddenCount(total: number, limit: number): number {
  return Math.max(0, total - limit);
}
