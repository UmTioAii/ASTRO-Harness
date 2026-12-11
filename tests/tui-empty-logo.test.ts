import { describe, expect, test } from "bun:test";
import { displayWidth, renderTimeline } from "../src/tui/timeline";

const status = { model: "anthropic/claude-sonnet-4", mode: "ask", costUsd: 0.0021 };
const empty = (width: number): string[] => renderTimeline({ state: { kind: "empty" }, status }, width);

// The approved drawing (tuix-rescue D4, #846): the outer rows of the five-row lockup.
const FIRST_ROW = "  ▄    ▄▄▄ ▄▄▄ ▄▄▄ ▄▄  ▄▄▄";
const LAST_ROW = "  ▀    ▀ ▀ ▀▀▀  ▀  ▀ ▀ ▀▀▀";

describe("empty state lockup (F6, #846)", () => {
  test("draws the five-row lockup at 60, 80 and 120 columns", () => {
    for (const width of [60, 80, 120]) {
      const joined = empty(width).join("\n");
      expect(joined).toContain(FIRST_ROW);
      expect(joined).toContain(LAST_ROW);
    }
  });

  test("below 60 columns keeps the plain ASTRO word", () => {
    const joined = empty(40).join("\n");
    expect(joined).toContain("ASTRO");
    expect(joined).not.toContain(FIRST_ROW);
  });

  test("no lockup line exceeds the width", () => {
    for (const width of [60, 80, 120]) {
      for (const line of empty(width)) expect(displayWidth(line)).toBeLessThanOrEqual(width);
    }
  });
});
