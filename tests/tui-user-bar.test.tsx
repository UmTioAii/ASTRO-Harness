import { describe, expect, test } from "bun:test";
import { render } from "ink-testing-library";
import { EntryLine, entryTextOf } from "../src/tui/entries";
import { getThemeColors } from "../src/tui/theme";
import { displayWidth, renderTimeline, renderTimelineZones, type TimelineEntry, type TimelineView } from "../src/tui/timeline";

const status = { model: "anthropic/claude-sonnet-4", mode: "ask", costUsd: 0.0021 };
const prompt = "why did the ledger grow?";
const turn = (entries: TimelineEntry[]): TimelineView["turn"] => ({ id: "t", prompt, status: "done", entries });
const view = (entries: TimelineEntry[], expanded?: TimelineView["expanded"]): TimelineView => ({
  state: { kind: "done" },
  status,
  turn: turn(entries),
  ...(expanded === undefined ? {} : { expanded }),
});

describe("user bar and reasoning shape (F8, #870)", () => {
  test("the prompt carries the bar at column 0, not the old chevron", () => {
    const lines = renderTimeline(view([]), 80);
    // #915: a dim divider opens the turn, then the bar row.
    expect(lines[0]).toMatch(/^─+$/);
    expect(lines[1]).toBe(`▌ ${prompt}`);
    expect(lines[1]).not.toContain(">");
    expect(displayWidth("▌")).toBe(2);
    const wide = renderTimeline(view([]), 120);
    expect(wide[0]).toMatch(/^ {2}─+$/);
    expect(wide[1]).toBe(`  ▌ ${prompt}`);
  });

  test("the committed user entry uses the bar in text and Ink", () => {
    expect(entryTextOf({ kind: "user", text: "!bun test" })).toBe("▌ !bun test");
    const frame = render(<EntryLine entry={{ kind: "user", text: "!bun test" }} colors={getThemeColors("dark")} />).lastFrame() ?? "";
    expect(frame).toContain("▌ !bun test");
    expect(frame).not.toContain("> ");
  });

  test("expanded reasoning exposes only its body rows to the zone", () => {
    const zones = renderTimelineZones(view([{ kind: "reasoning", text: "step one\nstep two", durationMs: 3200 }], { reasoning: true }), 80);
    expect(zones.reasoning).toHaveLength(2);
    for (const index of zones.reasoning) expect(zones.timeline[index]).toContain("step");
    expect(zones.timeline[1]).toContain("▌");
  });

  test("collapsed or absent reasoning exposes no body rows and no placeholder", () => {
    const collapsed = renderTimelineZones(view([{ kind: "reasoning", text: "step one", durationMs: 3200 }]), 80);
    expect(collapsed.reasoning).toHaveLength(0);
    expect(collapsed.timeline.join("\n")).toContain("▸ reasoning");
    const absent = renderTimelineZones(view([{ kind: "answer", markdown: "done" }]), 80);
    expect(absent.reasoning).toHaveLength(0);
    expect(absent.timeline.join("\n")).not.toContain("reasoning");
  });

  test("the streaming answer keeps the reasoning rows for the tint", () => {
    const view: TimelineView = {
      state: { kind: "streaming", partial: "" },
      status,
      expanded: { reasoning: true },
      turn: turn([
        { kind: "reasoning", text: "step one\nstep two", durationMs: 3200 },
        { kind: "answer", markdown: "the answer" },
      ]),
    };
    const zones = renderTimelineZones(view, 80, undefined, true);
    expect(zones.reasoning).toHaveLength(2);
  });

  test("the bar keeps every rendered line within the terminal", () => {
    for (const width of [60, 80, 120]) {
      for (const line of renderTimeline(view([{ kind: "reasoning", text: "x", durationMs: 10 }], { reasoning: true }), width)) {
        expect(displayWidth(line), `@${width}`).toBeLessThanOrEqual(width);
      }
    }
  });
});
