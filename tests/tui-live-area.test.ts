import { expect, test } from "bun:test";
import { renderTimelineZones, type TimelineView } from "../src/tui/timeline";
import { frameOverflowsViewport, liveAreaBudget } from "../src/tui/viewport";

const ROWS = 40;
const WIDTH = 80;

/** A live turn whose reasoning grows to `lines` rows: the shape that breaks the frame. */
function reasoningView(lines: number): TimelineView {
  const text = Array.from({ length: lines }, (_, index) => `reasoning line ${index}`).join("\n");
  return {
    state: { kind: "streaming", partial: "" },
    turn: {
      id: "t1",
      prompt: "why is the frame redrawing",
      entries: [{ kind: "reasoning", text }],
      status: "running",
    },
    status: { model: "p/m1", mode: "ask", costUsd: 0.001 },
    expanded: { reasoning: true },
  };
}

test("the live-area budget subtracts the chrome the app renders around it (#726)", () => {
  expect(liveAreaBudget(ROWS, { composerLines: 1, statusLines: 1, toastLines: 0, extraLines: 0 })).toBe(ROWS - 2);
  // An approval owns two composer lines and a toast adds one more.
  expect(liveAreaBudget(ROWS, { composerLines: 2, statusLines: 1, toastLines: 1, extraLines: 1 })).toBe(ROWS - 5);
});

test("300 reasoning lines keep the live area inside the budget, with one marker (#726)", () => {
  const budget = liveAreaBudget(ROWS, { composerLines: 1, statusLines: 1, toastLines: 0, extraLines: 0 });
  const zones = renderTimelineZones(reasoningView(300), WIDTH, budget);
  expect(zones.timeline.length).toBeLessThanOrEqual(budget);
  const markers = zones.timeline.filter((line) => line.includes("lines above"));
  expect(markers).toHaveLength(1);
  expect(markers[0]).toMatch(/… 2\d\d lines above/);
  // The tail survives: the newest lines are the ones the user reads.
  const tail = zones.timeline.filter((line) => line.trim() !== "");
  expect(tail.at(-1)).toContain("reasoning line 299");
});

test("a body already inside the budget is rendered whole, without a marker (#726)", () => {
  const zones = renderTimelineZones(reasoningView(5), WIDTH, ROWS - 2);
  expect(zones.timeline.some((line) => line.includes("lines above"))).toBe(false);
  expect(zones.timeline.length).toBeGreaterThan(5);
});

test("a 300-delta stream never produces a frame taller than the viewport (#726)", () => {
  const budget = liveAreaBudget(ROWS, { composerLines: 1, statusLines: 1, toastLines: 0, extraLines: 0 });
  const reasoning = Array.from({ length: 300 }, (_, index) => `reasoning line ${index}`).join("\n");
  const overflows: number[] = [];
  for (let delta = 1; delta <= 300; delta += 1) {
    const view: TimelineView = {
      state: { kind: "streaming", partial: Array.from({ length: delta }, (_, index) => `answer line ${index}`).join("\n") },
      turn: { id: "t1", prompt: "why is the frame redrawing", entries: [{ kind: "reasoning", text: reasoning }], status: "running" },
      status: { model: "p/m1", mode: "ask", costUsd: 0.001 },
      expanded: { reasoning: true },
    };
    const zones = renderTimelineZones(view, WIDTH, budget);
    const frame = [...zones.timeline, ...zones.composer, ...zones.status];
    if (frameOverflowsViewport(frame, ROWS)) overflows.push(delta);
  }
  expect(overflows).toEqual([]);
});