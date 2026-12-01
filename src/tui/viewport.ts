/** Janelas de rolagem da TUI (#64): listas longas cabem na altura do terminal. */

export interface Window {
  readonly start: number;
  readonly end: number;
}

/** Janela [start, end) que mantém `selected` visível numa lista de `length`. */
export function listWindow(length: number, selected: number, max: number): Window {
  if (length <= 0 || max <= 0) return { start: 0, end: 0 };
  const count = Math.min(length, max);
  if (length <= max) return { start: 0, end: count };
  const start = Math.max(0, Math.min(selected - Math.floor(max / 2), length - max));
  return { start, end: start + count };
}

export interface RowOptions {
  /** Linhas assumidas quando o terminal não informa (80x24). */
  readonly fallback?: number;
  /** Piso de linhas úteis, mesmo em terminais minúsculos. */
  readonly min?: number;
  /** Teto de linhas úteis para não engolir a tela. */
  readonly cap?: number;
}

/** Linhas úteis de uma lista: altura do terminal menos o chrome fixo. */
export function listRows(rows: number | undefined, chrome: number, options: RowOptions = {}): number {
  const fallback = options.fallback ?? 24;
  const min = options.min ?? 3;
  const cap = options.cap ?? 12;
  const total = rows !== undefined && rows > 0 ? rows : fallback;
  return Math.max(min, Math.min(cap, total - chrome));
}

/** Chrome the app draws around the live area: composer, status line, toasts and queue. */
export interface LiveChrome {
  /** 1 line; 2 while an approval owns the composer. */
  readonly composerLines: number;
  /** The dim status line, always last. */
  readonly statusLines: number;
  /** Toasts visible in the frame. */
  readonly toastLines: number;
  /** Queue notice and any other occasional line outside the composer. */
  readonly extraLines: number;
}

/** Rows the thinking box can take while a turn is live: border, label, two bodies, border. */
export const THINKING_BOX_ROWS = 15;
/** Rows the box still costs when its body is collapsed: two borders and the label. */
export const THINKING_BOX_COLLAPSED_ROWS = 3;
/**
 * Rows an approval takes over the composer with: the box chrome plus the question, which
 * wraps in Ink, plus its answer line. `liveAreaBudget` adds this when an approval owns the
 * composer, so a long question cannot push the answer line below the fold.
 */
export const APPROVAL_TAKEOVER_ROWS = 8;

/**
 * Rows the composer really occupies: `marginTop`, the two box borders, the input row and the
 * hint row (`src/tui/composer.tsx`). The timeline's own one-line composer is never mounted
 * by `app.tsx`, so the budget must not count it.
 */
export const COMPOSER_ROWS = 5;

/**
 * Rows available for the live area (#726): without this bound the timeline grows past the
 * terminal height and Ink clears the whole screen on every frame.
 */
export function liveAreaBudget(rows: number | undefined, chrome: LiveChrome): number {
  const fallback = 24;
  const total = rows !== undefined && rows > 0 ? rows : fallback;
  const reserve = chrome.composerLines + chrome.statusLines + chrome.toastLines + chrome.extraLines;
  return Math.max(3, total - reserve);
}

/** A frame taller than the viewport makes Ink clear the screen. */
export function frameOverflowsViewport(lines: readonly string[], rows: number | undefined): boolean {
  const total = rows !== undefined && rows > 0 ? rows : 24;
  return lines.length > total;
}

/**
 * Clips a live body to `maxRows`: the last lines survive and one marker reports how many
 * are above them. Lines matching `pinned` are never clipped: an error, its hint and a
 * security notice must stay visible even when the reasoning stream is long (#726, I-11).
 * Keeps at least the marker plus one line, so the result never grows.
 */
export function capLiveLines(
  lines: readonly string[],
  maxRows: number,
  pinned?: (line: string) => boolean,
): readonly string[] {
  if (!Number.isFinite(maxRows)) return lines;
  const budget = Math.max(2, Math.floor(maxRows));
  if (lines.length <= budget) return lines;
  if (pinned === undefined) {
    const hidden = lines.length - budget + 1;
    return [`… ${hidden} lines above`, ...lines.slice(-(budget - 1))];
  }
  const kept: Array<{ index: number; line: string }> = [];
  const clipped: Array<{ index: number; line: string }> = [];
  lines.forEach((line, index) => (pinned(line) ? kept.push({ index, line }) : clipped.push({ index, line })));
  // The result never exceeds `budget`, marker included: pinned lines keep their priority but
  // the tail shrinks, and when even that is not enough the oldest pinned lines are dropped
  // (and counted in `hidden`) so the frame cannot outgrow the viewport.
  const pinnedRoom = Math.max(0, budget - 1);
  const pinnedKept = pinnedRoom === 0 ? [] : kept.slice(-pinnedRoom);
  const pinnedDropped = kept.length - pinnedKept.length;
  const room = Math.max(0, budget - pinnedKept.length - 1);
  // `slice(-0)` would return the whole array: an empty room keeps no tail at all.
  const tail = room === 0 ? [] : clipped.slice(-room);
  const order = [...pinnedKept, ...tail].sort((left, right) => left.index - right.index);
  const hidden = clipped.length - tail.length + pinnedDropped;
  return hidden === 0 ? order.map((item) => item.line) : [`… ${hidden} lines above`, ...order.map((item) => item.line)];
}

/**
 * Wraps one logical line into the rows a bordered box will really draw for it, so a cap
 * counts rows and not newlines. Breaks at the last space that fits and hard-splits a word
 * longer than the box, preserving every other character (indentation included). A box with
 * `paddingX={1}` and borders loses 4 columns.
 */
export function wrapToRows(line: string, maxWidth: number): readonly string[] {
  const width = Math.max(1, maxWidth);
  if (line === "") return [""];
  const rows: string[] = [];
  let start = 0;
  while (line.length - start > width) {
    let breakAt = -1;
    for (let index = start + width; index > start; index -= 1) {
      if (line[index] === " ") {
        breakAt = index;
        break;
      }
    }
    const end = breakAt === -1 ? start + width : breakAt;
    rows.push(line.slice(start, end));
    start = breakAt === -1 ? end : breakAt + 1;
  }
  rows.push(line.slice(start));
  return rows;
}