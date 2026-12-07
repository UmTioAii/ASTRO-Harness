import { describe, expect, test } from "bun:test";
import { displayWidth } from "../src/tui/timeline";
import { LOGO_EMBLEM_WIDTH, LOGO_GAP, LOGO_ROWS, LOGO_WORD } from "../src/tui/logo-grid";

describe("logo lockup grid (F6, #846)", () => {
  test("five rows share one display width", () => {
    expect(LOGO_ROWS).toHaveLength(5);
    const widths = new Set(LOGO_ROWS.map(displayWidth));
    expect(widths.size).toBe(1);
  });

  test("uses only half blocks and spaces", () => {
    for (const row of LOGO_ROWS) expect(row).toMatch(/^[▀▄█ ]+$/);
  });

  test("emblem and wordmark share the cap height and the baseline", () => {
    const wordStart = LOGO_EMBLEM_WIDTH + LOGO_GAP;
    for (const row of [LOGO_ROWS[0]!, LOGO_ROWS[4]!]) {
      expect(row.slice(0, LOGO_EMBLEM_WIDTH).trim()).not.toBe("");
      expect(row.slice(wordStart).trim()).not.toBe("");
    }
  });

  test("fits the 60-column band and keeps the plain word for narrower screens", () => {
    expect(Math.max(...LOGO_ROWS.map(displayWidth))).toBeLessThanOrEqual(58);
    expect(LOGO_WORD).toBe("ASTRO");
  });
});
