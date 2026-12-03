import { expect, test } from "bun:test";
import { render } from "ink-testing-library";
import { TimelineZone } from "../src/tui/timeline-zones";
import { getThemeColors } from "../src/tui/theme";
import { fitMarkdownToRows, markdownRows } from "../src/tui/markdown-model";
import type { TimelineView } from "../src/tui/timeline";
import { waitFor } from "./helpers/wait";

/**
 * F4 fixup (#818 review): the live-answer composition must be a hard cap at any budget,
 * the height probe must be width-aware, and the activity split must be structural (never
 * keyed on user-controlled text). I-03 is pinned on the clipped/fitted path too.
 *
 * `ink-testing-library` hardcodes `columns` to 100, so the rendered width is driven through
 * the fake stdout and a `resize`, never only by the `width` prop of the model.
 */
const colors = getThemeColors("dark");

function streamingView(prompt: string, markdown: string): TimelineView {
  return {
    state: { kind: "streaming", partial: "" },
    turn: { id: "t", prompt, entries: [{ kind: "answer", markdown }], status: "running" },
    status: { model: "p/m1", mode: "ask" },
  };
}

/** Renders the timeline zone at a real terminal width and returns the settled frame. */
async function frameAt(view: TimelineView, width: number, maxLiveRows: number): Promise<string> {
  const instance = render(<TimelineZone view={view} width={width} zone="timeline" maxLiveRows={maxLiveRows} colors={colors} answerAsComponent />);
  try {
    Object.defineProperty(instance.stdout, "columns", { get: () => width, configurable: true });
    Object.defineProperty(instance.stdout, "rows", { get: () => 40, configurable: true });
    instance.stdout.emit("resize");
    // The frame has landed at this width once no line is wider than the terminal. A wrapped
    // long answer starts wider than that, so this waits for the real narrow re-render.
    await waitFor(
      () => {
        const frame = instance.lastFrame() ?? "";
        return frame !== "" && frame.split("\n").every((line) => line.length <= width);
      },
      `frame at ${width} columns`,
    );
    return instance.lastFrame() ?? "";
  } finally {
    instance.unmount();
  }
}

/** Strict row count: a trailing structural blank is a real row and must be counted (#818). */
function rowCount(frame: string): number {
  return frame === "" ? 0 : frame.split("\n").length;
}

test("the live-answer composition never exceeds maxLiveRows, budgets 1-5 (#818)", async () => {
  const view = streamingView("oi", "l1\nl2\nl3");
  for (const budget of [1, 2, 3, 4, 5]) {
    expect(rowCount(await frameAt(view, 80, budget)), `budget ${budget}`).toBeLessThanOrEqual(budget);
  }
});

test("the height probe is width-aware: long text and code wrap and are capped (#818)", async () => {
  // Direct model assertions fail on the width-unaware parent: 100 columns is not one row at 20.
  const text = "x".repeat(100);
  expect(markdownRows(text, 20)).toBeGreaterThan(1);
  expect(markdownRows(fitMarkdownToRows(text, 3, 20), 20)).toBeLessThanOrEqual(3);

  // A code block pays its two borders plus the line wrapped inside the content width.
  const code = "```\n" + "y".repeat(100) + "\n```";
  expect(markdownRows(code, 20)).toBeGreaterThan(markdownRows(code, 100));
  expect(markdownRows(fitMarkdownToRows(code, 3, 20), 20)).toBeLessThanOrEqual(3);

  // And the real Ink frame at 20 columns still holds the cap for both shapes.
  expect(rowCount(await frameAt(streamingView("oi", text), 20, 6))).toBeLessThanOrEqual(6);
  expect(rowCount(await frameAt(streamingView("oi", code), 20, 6))).toBeLessThanOrEqual(6);
});

test("a prompt containing the activity glyph does not move the answer (#818)", async () => {
  const frame = await frameAt(streamingView("what does ▸ responding mean?", "resposta final"), 80, 20);
  const prompt = frame.indexOf("what does");
  const answer = frame.indexOf("resposta final");
  const activity = frame.indexOf("▸ responding", answer);
  expect(prompt).toBeGreaterThanOrEqual(0);
  expect(answer).toBeGreaterThan(prompt);
  expect(activity).toBeGreaterThan(answer);
});

test("no dangling marker when the budget cannot hold one answer row (#818)", async () => {
  // At maxLiveRows 3 there is room for the prompt + activity + blank, not for the answer.
  // A `… N lines above` marker with no answer under it is worse than no marker at all.
  const frame = await frameAt(streamingView("oi", "l1\nl2\nl3"), 80, 3);
  expect(frame).not.toContain("lines above");
  expect(rowCount(frame)).toBeLessThanOrEqual(3);
});

test("the clipped live answer is redacted before it is fitted (#818, I-03)", async () => {
  // Built at runtime so the gate never sees a credential-shaped literal in the diff.
  const secret = "sk-" + "a".repeat(16);
  const frame = await frameAt(streamingView("oi", `segunda\nultima\n${secret}`), 80, 6);
  expect(frame).toContain("[REDACTED]");
  expect(frame).not.toContain(secret);
  expect(frame).not.toContain("a".repeat(16));
});
