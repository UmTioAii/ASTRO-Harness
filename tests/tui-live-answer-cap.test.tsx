import { expect, test } from "bun:test";
import { render } from "ink-testing-library";
import { TimelineZone } from "../src/tui/timeline-zones";
import { getThemeColors } from "../src/tui/theme";
import type { TimelineView } from "../src/tui/timeline";

/**
 * F4 fixup (#818 review): the live-answer composition must be a hard cap at any budget,
 * the height probe must be width-aware, and the activity split must be structural (never
 * keyed on user-controlled text).
 */
const colors = getThemeColors("dark");

function streamingView(prompt: string, markdown: string): TimelineView {
  return {
    state: { kind: "streaming", partial: "" },
    turn: { id: "t", prompt, entries: [{ kind: "answer", markdown }], status: "running" },
    status: { model: "p/m1", mode: "ask" },
  };
}

function heightOf(view: TimelineView, width: number, maxLiveRows: number): number {
  const instance = render(<TimelineZone view={view} width={width} zone="timeline" maxLiveRows={maxLiveRows} colors={colors} answerAsComponent />);
  try {
    const frame = (instance.lastFrame() ?? "").replace(/\n$/, "");
    return frame === "" ? 0 : frame.split("\n").length;
  } finally {
    instance.unmount();
  }
}

test("the live-answer composition never exceeds maxLiveRows, budgets 1-5 (#818)", () => {
  const view = streamingView("oi", "l1\nl2\nl3");
  for (const budget of [1, 2, 3, 4, 5]) {
    expect(heightOf(view, 80, budget), `budget ${budget}`).toBeLessThanOrEqual(budget);
  }
});

test("the height probe is width-aware: a long answer wraps and is capped (#818)", () => {
  // One logical line of 100 columns wraps to ~5 rows at width 20; the cap must still hold.
  const view = streamingView("oi", "x".repeat(100));
  expect(heightOf(view, 20, 6)).toBeLessThanOrEqual(6);
  // A long code line also wraps inside its box (borders + padding), still capped.
  const code = streamingView("oi", "```\n" + "y".repeat(100) + "\n```");
  expect(heightOf(code, 20, 6)).toBeLessThanOrEqual(6);
});

test("a prompt containing the activity glyph does not move the answer (#818)", () => {
  const view = streamingView("what does ▸ responding mean?", "resposta final");
  const instance = render(<TimelineZone view={view} width={80} zone="timeline" maxLiveRows={20} colors={colors} answerAsComponent />);
  try {
    const frame = instance.lastFrame() ?? "";
    const prompt = frame.indexOf("what does");
    const answer = frame.indexOf("resposta final");
    const activity = frame.indexOf("▸ responding", answer);
    expect(prompt).toBeGreaterThanOrEqual(0);
    expect(answer).toBeGreaterThan(prompt);
    expect(activity).toBeGreaterThan(answer);
  } finally {
    instance.unmount();
  }
});
