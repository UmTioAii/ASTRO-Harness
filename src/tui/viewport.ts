/** Janelas de rolagem da TUI (#64): listas longas cabem na altura do terminal. */

/** East Asian wide/emoji, and the East-Asian-Ambiguous glyphs this renderer emits, take two columns. */
const WIDE = /[\u1100-\u115f\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]|[\u{1f300}-\u{1f64f}\u{1f680}-\u{1f6ff}\u{1f900}-\u{1f9ff}]/u;
const AMBIGUOUS = /[·•…→▸▀▄█✓✔✗❯▌]/;

/** Columns a character occupies: the row model must measure columns, not UTF-16 units. */
export function cellWidth(char: string): number {
  return WIDE.test(char) || AMBIGUOUS.test(char) ? 2 : 1;
}

/** Display width in terminal columns (#726). */
export function displayWidth(text: string): number {
  let total = 0;
  for (const char of text) total += cellWidth(char);
  return total;
}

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

/** Clips one line to `max` terminal columns so Ink never wraps it (#928). */
export function clipLine(text: string, max: number): string {
  if (max <= 0) return "";
  if (displayWidth(text) <= max) return text;
  const budget = max - Math.max(1, displayWidth("…"));
  let out = "";
  let used = 0;
  for (const char of text) {
    const width = cellWidth(char);
    if (used + width > budget) break;
    out += char;
    used += width;
  }
  return `${out}…`;
}

/** Clips every line of a block; the caller keeps the row budget. */
export function clipLines(lines: readonly string[], max: number): string[] {
  return lines.map((line) => clipLine(line, max));
}

/** Clips a multi-line message to at most `maxRows` wrapped rows, keeping the tail (#928). */
export function clipTextRows(text: string, maxRows: number, width: number): string {
  const limit = Math.max(1, maxRows);
  const rows = text.split("\n").flatMap((line) => [...wrapToRows(line, width)]);
  if (rows.length <= limit) return rows.join("\n");
  const head = rows.slice(0, Math.max(0, limit - 2));
  return [...head, "…", rows[rows.length - 1] ?? ""].slice(-limit).join("\n");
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
  /**
   * Queue notice, hidden-history marker, mode banner and any other occasional line drawn in
   * the dynamic frame outside the composer. Never the committed `<Static>` scrollback: Ink
   * bounds only the dynamic frame by the viewport (#784).
   */
  readonly extraLines: number;
}

/**
 * Rows a bordered thinking box *would* take while a turn is live: border, label, two
 * bodies, border. No app path draws that box any more (#729); the constants survive only
 * so `tests/tui-live-area.test.tsx` can keep pricing the budget arithmetic against the
 * chrome shape that motivated it. Do not reintroduce the box to "use" them.
 */
export const THINKING_BOX_ROWS = 15;
/** Rows each of the two bodies inside that box keeps, so the box honors its budget. */
export const THINKING_BOX_BODY_ROWS = 6;
/** Rows the box still costs when its body is collapsed: two borders and the label. */
export const THINKING_BOX_COLLAPSED_ROWS = 3;
/**
 * Rows the composer really occupies: `marginTop`, the two box borders, the input row and the
 * hint row (`src/tui/composer.tsx`). The timeline's own one-line composer is never mounted
 * by `app.tsx`, so the budget must not count it. An approval adds its own question, which
 * wraps, plus its answer line: `approvalRows` counts the real number so a long question
 * cannot push the answer line below the fold.
 */
export const COMPOSER_ROWS = 5;
/**
 * Rows an approval takes over the composer with: the box chrome (margin, two borders), the
 * question and the answer row. The composer collapses the question's line breaks into a space
 * and appends `" · tab shows diff"` when the approval carries a diff (`src/tui/composer.tsx`),
 * and Ink wraps the joined text at `columns - 4`, so the count must wrap the same text.
 */
export function approvalRows(question: string, columns: number, hasDiff = false): number {
  const text = `${question.replace(/\r?\n/g, " ")}${hasDiff ? " · tab shows diff" : ""}`;
  return 4 + wrapToRows(text, Math.max(1, columns - 4)).length;
}

/**
 * Rows available for the live area (#726): without this bound the timeline grows past the
 * terminal height and Ink clears the whole screen on every frame.
 */
export function liveAreaBudget(rows: number | undefined, chrome: LiveChrome): number {
  const fallback = 24;
  const total = rows !== undefined && rows > 0 ? rows : fallback;
  const reserve = chrome.composerLines + chrome.statusLines + chrome.toastLines + chrome.extraLines;
  // No floor: when the priced chrome alone fills the terminal the live area is empty, and the
  // caller drops the live zone instead of drawing a frame taller than the viewport (#726, #784).
  return Math.max(0, total - reserve);
}

/** A frame taller than the viewport makes Ink clear the screen. */
export function frameOverflowsViewport(lines: readonly string[], rows: number | undefined): boolean {
  const total = rows !== undefined && rows > 0 ? rows : 24;
  return lines.length > total;
}

/**
 * Rows a block of text really occupies once the terminal wraps it (#726): the budget cannot
 * count a long status line, a wrapped approval question or a multi-line history entry as one
 * row. Every logical line keeps its own breaks and then wraps to the given width.
 */
export function estimateRows(text: string, width: number): number {
  const columns = Math.max(1, width);
  return text.split("\n").reduce((total, line) => total + wrapToRows(line, columns).length, 0);
}

/**
 * Rows the frame occupies once each part is wrapped (#726): a part is either a fixed row
 * count (a box border, a label) or text that wraps. This is the guard the live-area budget
 * needs: it models the frame the app draws instead of assuming one row per entry.
 */
export function frameRows(parts: ReadonlyArray<readonly string[] | number | string>, width: number): number {
  const columns = Math.max(1, width);
  return parts.reduce((total: number, part) => {
    if (typeof part === "number") return total + Math.max(0, Math.floor(part));
    const lines = Array.isArray(part) ? part : [part];
    return total + lines.reduce((sum, line) => sum + estimateRows(line, columns), 0);
  }, 0);
}

/**
 * Clips a live body to `maxRows`: the last lines survive and one marker reports how many
 * are above them. `priority` is an index-aware mapping the caller derives from the entry that
 * produced the line (never from the rendered glyphs, which model text can imitate): `0` is a
 * line that must survive first — a failed tool naming the refused command, an error — and `1`
 * is its supporting body or hint (#726, I-11). Lines are kept by priority and then by
 * recency, so on a short live area the refusal survives its own body. The result never exceeds
 * `maxRows`, marker included; when even the pinned lines do not fit, the lowest priority and
 * oldest are dropped and counted in the marker.
 */
export function capLiveLines(
  lines: readonly string[],
  maxRows: number,
  priority?: (line: string, index: number) => number,
): readonly string[] {
  if (!Number.isFinite(maxRows)) return lines;
  const budget = Math.max(2, Math.floor(maxRows));
  if (lines.length <= budget) return lines;
  if (priority === undefined) {
    const hidden = lines.length - budget + 1;
    return [`… ${hidden} lines above`, ...lines.slice(-(budget - 1))];
  }
  const pinned: Array<{ index: number; line: string; rank: number }> = [];
  const plain: Array<{ index: number; line: string }> = [];
  lines.forEach((line, index) => {
    const rank = priority(line, index);
    if (rank >= 0) pinned.push({ index, line, rank });
    else plain.push({ index, line });
  });
  // Rank first, then recency: the refusal outlives its own body.
  const ranked = [...pinned].sort((left, right) => left.rank - right.rank || right.index - left.index);
  const pinnedRoom = Math.max(0, budget - 1);
  const pinnedKept = pinnedRoom === 0 ? [] : ranked.slice(0, pinnedRoom);
  const pinnedDropped = pinned.length - pinnedKept.length;
  const room = Math.max(0, budget - pinnedKept.length - 1);
  // `slice(-0)` would return the whole array: an empty room keeps no tail at all.
  const tail = room === 0 ? [] : plain.slice(-room);
  const order = [...pinnedKept, ...tail].sort((left, right) => left.index - right.index);
  const hidden = plain.length - tail.length + pinnedDropped;
  return hidden === 0 ? order.map((item) => item.line) : [`… ${hidden} lines above`, ...order.map((item) => item.line)];
}

/**
 * Wraps one logical line into the rows a bordered box will really draw for it, so a cap
 * counts rows and not newlines. Breaks at the last space that fits and hard-splits a word
 * longer than the box, preserving every other character (indentation included), and measures
 * in display columns, so a CJK line is priced as the two columns it occupies. A box with
 * `paddingX={1}` and borders loses 4 columns.
 */
export function wrapToRows(line: string, maxWidth: number): readonly string[] {
  const width = Math.max(1, maxWidth);
  if (line === "") return [""];
  const rows: string[] = [];
  let start = 0;
  while (displayWidth(line.slice(start)) > width) {
    // The furthest prefix that still fits, then the last space inside it as the break.
    let end = start;
    let used = 0;
    let breakAt = -1;
    while (end < line.length) {
      const step = cellWidth(line[end]!);
      if (used + step > width) break;
      if (line[end] === " ") breakAt = end;
      used += step;
      end += 1;
    }
    let cut = breakAt === -1 ? end : breakAt;
    // A glyph wider than the budget (CJK/emoji in a 1-column budget) never advances
    // `end`; emit it alone so the loop always makes progress (#1002). The row overflows
    // by design at degenerate widths — callers with budget >= 2 are unaffected.
    if (cut === start) cut = start + 1;
    rows.push(line.slice(start, cut));
    start = breakAt === -1 ? cut : breakAt + 1;
  }
  rows.push(line.slice(start));
  return rows;
}