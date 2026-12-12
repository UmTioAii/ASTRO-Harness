/**
 * #916 RED — braille spinner on the activity line. With fake timers the frames
 * advance while busy; non-TTY and `minimal` keep the static `▸` glyph, and only
 * the live (dynamic) view carries the glyph — the committed `<Static>` path never
 * receives one.
 */
import { afterEach, describe, expect, jest, test } from "bun:test";
import { render } from "ink-testing-library";
import { Text } from "ink";
import { act, createElement } from "react";
import { renderTimelineZones, type TimelineView } from "../src/tui/timeline";
// Namespace import: the new #916 exports must fail only these describes in RED,
// never the rest of the suite.
import * as clock from "../src/tui/use-turn-clock";

const status = { model: "p/m1", mode: "ask" };
const BRAILLE = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/;

describe("spinner glyph and selector (#916)", () => {
  test("braille frames cycle in order and wrap", () => {
    expect(clock.SPINNER_FRAMES).toEqual(["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]);
    expect(clock.SPINNER_INTERVAL_MS).toBe(80);
    expect(clock.spinnerGlyph(0)).toBe("⠋");
    expect(clock.spinnerGlyph(9)).toBe("⠏");
    expect(clock.spinnerGlyph(10)).toBe("⠋");
    expect(clock.spinnerGlyph(26)).toBe("⠦"); // 26 % 10 = 6, still wrapped
  });

  test("non-TTY and minimal keep the static glyph; a TTY outside minimal animates", () => {
    expect(clock.activityGlyphFor({ tty: false, verbosity: "standard", frame: 3 })).toBe("▸");
    expect(clock.activityGlyphFor({ tty: true, verbosity: "minimal", frame: 3 })).toBe("▸");
    expect(clock.activityGlyphFor({ tty: true, verbosity: "standard", frame: 3 })).toBe("⠸");
    expect(clock.activityGlyphFor({ tty: true, verbosity: "full", frame: 7 })).toBe("⠧");
  });
});

describe("activity line rendering (#916)", () => {
  test("streaming and thinking lines carry the glyph when the view provides one", () => {
    const streaming: TimelineView = { state: { kind: "streaming", partial: "" }, status, activityGlyph: "⠋" };
    expect(renderTimelineZones(streaming, 80).timeline.join("\n")).toContain("⠋ responding");
    const thinking: TimelineView = { state: { kind: "thinking", elapsedMs: 2000 }, status, activityGlyph: "⠙" };
    expect(renderTimelineZones(thinking, 80).timeline.join("\n")).toContain("⠙ thinking");
  });

  test("without the glyph the static ▸ is unchanged (the non-TTY default)", () => {
    const streaming: TimelineView = { state: { kind: "streaming", partial: "" }, status };
    const text = renderTimelineZones(streaming, 80).timeline.join("\n");
    expect(text).toContain("▸ responding");
    expect(text).not.toMatch(BRAILLE);
  });
});

describe("useSpinnerClock with fake timers (#916)", () => {
  const g = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  let previous: boolean | undefined;

  function Probe({ busy }: { busy: boolean }) {
    const frame = clock.useSpinnerClock(busy);
    return createElement(Text, null, `frame:${frame}`);
  }

  afterEach(() => {
    g.IS_REACT_ACT_ENVIRONMENT = previous;
    jest.useRealTimers();
  });

  test("frames advance ~80 ms apart while busy and stay put when idle", async () => {
    previous = g.IS_REACT_ACT_ENVIRONMENT;
    g.IS_REACT_ACT_ENVIRONMENT = true;
    jest.useFakeTimers();
    // Render inside act so the initial frame flushes under fake timers.
    let busy!: ReturnType<typeof render>;
    await act(async () => {
      busy = render(createElement(Probe, { busy: true }));
    });
    try {
      expect(busy.lastFrame()).toContain("frame:0");
      await act(async () => {
        jest.advanceTimersByTime(clock.SPINNER_INTERVAL_MS * 3);
      });
      expect(busy.lastFrame()).toContain("frame:3");
      await act(async () => {
        jest.advanceTimersByTime(clock.SPINNER_INTERVAL_MS * 2);
      });
      expect(busy.lastFrame()).toContain("frame:5");
    } finally {
      busy.unmount();
    }
    let idle!: ReturnType<typeof render>;
    await act(async () => {
      idle = render(createElement(Probe, { busy: false }));
    });
    try {
      await act(async () => {
        jest.advanceTimersByTime(clock.SPINNER_INTERVAL_MS * 10);
      });
      expect(idle.lastFrame()).toContain("frame:0");
    } finally {
      idle.unmount();
    }
  });
});
