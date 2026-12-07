import { displayWidth } from "./viewport";

/**
 * F6 (#846): the approved 5-row lockup — a star emblem, a two-column gap and the
 * `ASTRO` wordmark on one baseline, drawn on the pixel grid with `▀ ▄ █`.
 * Rows are padded so every one measures the same display width under the renderer's
 * conservative rule (East-Asian-ambiguous half blocks count two).
 */
export const LOGO_EMBLEM_WIDTH = 5;
export const LOGO_GAP = 2;
export const LOGO_WORD = "ASTRO";

const RAW_ROWS: readonly string[] = [
  "  ▄    ▄▄▄ ▄▄▄ ▄▄▄ ▄▄  ▄▄▄",
  " ▄█▄   █▀█ █▀▀ ▀█▀ █▀█ █ █",
  "▄███▄  █▄█ ▀▀█  █  █▄▀ █ █",
  " ▀█▀   █ █ ▄▄█  █  █ █ █ █",
  "  ▀    ▀ ▀ ▀▀▀  ▀  ▀ ▀ ▀▀▀",
];

const WIDTH = Math.max(...RAW_ROWS.map(displayWidth));

/** The five rows, each padded to one display width so the lockup aligns in both width models. */
export const LOGO_ROWS: readonly string[] = RAW_ROWS.map(
  (row) => row.padEnd(row.length + WIDTH - displayWidth(row)),
);
