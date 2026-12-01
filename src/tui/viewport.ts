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

/** Rows the collapsed thinking box can take while a turn is live: border, label, body, border. */
export const THINKING_BOX_ROWS = 9;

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
 * are above them. Keeps at least the marker plus one line, so the result never grows.
 */
export function capLiveLines(lines: readonly string[], maxRows: number): readonly string[] {
  const budget = Math.max(2, Math.floor(maxRows));
  if (lines.length <= budget) return lines;
  const hidden = lines.length - budget + 1;
  return [`… ${hidden} lines above`, ...lines.slice(-(budget - 1))];
}

/**
 * Wraps one logical line into the rows a bordered box will really draw for it, so a cap
 * counts rows and not newlines. A word longer than the box is hard-split, as a terminal
 * would. A box with `paddingX={1}` and borders loses 4 columns.
 */
export function wrapToRows(line: string, maxWidth: number): readonly string[] {
  const width = Math.max(1, maxWidth);
  if (line === "") return [""];
  const rows: string[] = [];
  let current = "";
  for (const word of line.split(" ")) {
    let rest = word;
    while (rest.length > width) {
      if (current !== "") {
        rows.push(current);
        current = "";
      }
      rows.push(rest.slice(0, width));
      rest = rest.slice(width);
    }
    const candidate = current === "" ? rest : `${current} ${rest}`;
    if (candidate.length > width) {
      rows.push(current);
      current = rest;
      continue;
    }
    current = candidate;
  }
  rows.push(current);
  return rows;
}