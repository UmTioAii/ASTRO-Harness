import { expect, test } from "bun:test";
import { render } from "ink-testing-library";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderInfo, SendTurnOptions, TurnResult } from "../src/chat/agent-session";
import type { ChatSession } from "../src/chat/repl";
import type { TurnEvent } from "../src/chat/turn-events";
import { TuiApp } from "../src/tui/app";
import { renderTimeline, renderTimelineZones, type TimelineView } from "../src/tui/timeline";
import { composerChromeRows, composerHint } from "../src/tui/composer";
import { capLiveLines, displayWidth, estimateRows, frameOverflowsViewport, frameRows, liveAreaBudget, wrapToRows, approvalRows, COMPOSER_ROWS, THINKING_BOX_COLLAPSED_ROWS, THINKING_BOX_ROWS } from "../src/tui/viewport";
import { TurnGate, waitFor } from "./helpers/wait";

const ROWS = 40;
const WIDTH = 120;

/** A live turn whose reasoning grows to `lines` rows: the shape that breaks the frame. */
function reasoningView(lines: number): TimelineView {
  const text = Array.from({ length: lines }, (_, index) => `reasoning line ${index}`).join("\n");
  return {
    state: { kind: "streaming", partial: "" },
    turn: { id: "t1", prompt: "why is the frame redrawing", entries: [{ kind: "reasoning", text }], status: "running" },
    status: { model: "p/m1", mode: "ask", costUsd: 0.001 },
    expanded: { reasoning: true },
  };
}

function result(final: string): TurnResult {
  return {
    final, model: "p/m1", steps: 1, tokensIn: 10, tokensOut: 5, costUsd: 0.001,
    totalTokensIn: 10, totalTokensOut: 5, totalCostUsd: 0.001,
    contextTokens: 10, contextLimit: 100, contextRatio: 0.1, warning: false, trimmed: false, servedModels: [],
  };
}

/** Streams `lines` reasoning deltas and then parks, so the in-flight frame stays observable. */
class LiveSession implements ChatSession {
  model = "p/m1";
  sent: string[] = [];
  park: TurnGate | undefined;
  /** Also streams `answers` answer deltas, so the thinking box carries both bodies. */
  constructor(private readonly lines: number, private readonly answers = 0) {}
  compact(): Promise<string> {
    return Promise.resolve("unused");
  }
  async send(
    prompt: string,
    signal?: AbortSignal,
    onToken?: (text: string) => void,
    _attachments?: Parameters<ChatSession["send"]>[3],
    turn?: SendTurnOptions,
  ): Promise<TurnResult> {
    void signal;
    this.sent.push(prompt);
    onToken?.("parcial");
    const at = new Date().toISOString();
    for (let index = 0; index < this.lines; index++) {
      const event: TurnEvent = { kind: "reasoning.delta", turnId: "t", text: `linha ${index}\n`, at };
      turn?.observer?.(event);
    }
    for (let index = 0; index < this.answers; index++) {
      const event: TurnEvent = { kind: "answer.delta", turnId: "t", text: `resposta ${index}\n`, at };
      turn?.observer?.(event);
    }
    if (this.park !== undefined) await this.park.enter();
    return result(`eco:${prompt}`);
  }
  clear(): Promise<void> {
    return Promise.resolve();
  }
  resume(): Promise<void> {
    return Promise.resolve();
  }
  setModel(ref: string): string {
    this.model = ref;
    return ref;
  }
  listModels(): string[] {
    return ["p/m1"];
  }
  permissionMode(): "ask" {
    return "ask";
  }
  providerName(): string {
    return "p";
  }
  snapshot(): ReturnType<ChatSession["snapshot"]> {
    return { id: "s1", startedAt: new Date().toISOString(), model: "p/m1", messages: [], turns: 0, tokensIn: 10, tokensOut: 5, costUsd: 0.001 };
  }
  listProviders(): ProviderInfo[] {
    return [{ name: "p", kind: "openai-compat", credentialRef: "KEY", quotaDomain: "p", models: ["m1"] }];
  }
  setProvider(name: string): string {
    return name;
  }
  close(): Promise<void> { return Promise.resolve(); }
}

test("the live-area budget subtracts the chrome the app renders around it (#726)", () => {
  expect(liveAreaBudget(ROWS, { composerLines: COMPOSER_ROWS, statusLines: 1, toastLines: 0, extraLines: 0 })).toBe(ROWS - COMPOSER_ROWS - 1);
  // An approval adds one composer line and a toast one more; the thinking box adds its rows.
  expect(liveAreaBudget(ROWS, { composerLines: COMPOSER_ROWS + 1, statusLines: 1, toastLines: 1, extraLines: THINKING_BOX_ROWS })).toBe(ROWS - COMPOSER_ROWS - 3 - THINKING_BOX_ROWS);
});

test("300 reasoning lines keep the live area inside the budget, with one marker (#726)", () => {
  const budget = liveAreaBudget(ROWS, { composerLines: COMPOSER_ROWS, statusLines: 1, toastLines: 0, extraLines: 0 });
  const zones = renderTimelineZones(reasoningView(300), WIDTH, budget);
  expect(zones.timeline.length).toBeLessThanOrEqual(budget);
  const markers = zones.timeline.filter((line) => /^… \d+ lines above$/.test(line.trim()));
  expect(markers).toHaveLength(1);
  expect(Number(/(\d+)/.exec(markers[0] ?? "")?.[1] ?? 0)).toBeGreaterThan(250);
  // The tail survives: the newest lines are the ones the user reads.
  const tail = zones.timeline.filter((line) => line.trim() !== "");
  expect(tail.some((line) => line.includes("reasoning line 299"))).toBe(true);
});

test("a body already inside the budget is rendered whole, without a marker (#726)", () => {
  const zones = renderTimelineZones(reasoningView(5), WIDTH, ROWS - COMPOSER_ROWS - 1);
  expect(zones.timeline.some((line) => /^… \d+ lines above$/.test(line.trim()))).toBe(false);
  expect(zones.timeline.filter((line) => line.trim() !== "")).toEqual([
    // #915: the dim divider opens the turn.
    `  ${"─".repeat(100)}`,
    "  ▌ why is the frame redrawing",
    "  ▸ reasoning",
    "    reasoning line 0",
    "    reasoning line 1",
    "    reasoning line 2",
    "    reasoning line 3",
    "    reasoning line 4",
    // One activity line, with the live answer on its own entries (#729).
    "  ▸ responding",
  ]);
});

test("the empty-state identity is never clipped, however short the terminal (#726)", () => {
  const zones = renderTimelineZones({ state: { kind: "empty" }, status: { model: "p/m1", mode: "ask" } }, WIDTH, 3);
  expect(zones.identity.length).toBeGreaterThan(3);
  expect(zones.identity.some((line) => /lines above/.test(line))).toBe(false);
});

test("the thinking box keeps its own budget inside the frame (#726)", () => {
  // The box is live chrome too: border, label, two bodies and border stay inside the budget,
  // and it still costs rows when its body is collapsed.
  expect(THINKING_BOX_ROWS).toBe(15);
  expect(THINKING_BOX_COLLAPSED_ROWS).toBe(3);
  const body = capLiveLines(Array.from({ length: 200 }, (_, index) => `line ${index}`), 6);
  expect(body).toHaveLength(6);
  expect(body[0]).toContain("lines above");
  expect(body.at(-1)).toBe("line 199");
});

test("wrapToRows prices rows in display columns and keeps the characters (#726)", () => {
  // Row counts: a hard split takes every column the row can hold.
  expect(wrapToRows("abcdefgh", 3)).toEqual(["abc", "def", "gh"]);
  expect(wrapToRows("", 3)).toEqual([""]);
  expect(wrapToRows("ab", 2)).toEqual(["ab"]);
  expect(wrapToRows("ab", 1)).toEqual(["a", "b"]);
  // A wide character is two columns, so it is priced as two.
  expect(estimateRows(String.fromCharCode(0x4e2d).repeat(10), 10)).toBe(2);
// No character is lost except a space a fold consumes, and no row exceeds the width.
  for (const line of ["  indented reasoning that wraps across several rows", "a    b", " ab", "abc "]) {
    for (const width of [1, 2, 3, 7, 40]) {
      const rows = wrapToRows(line, width);
      expect(rows.join("").replace(/ /g, "")).toBe(line.replace(/ /g, ""));
      for (const row of rows) expect(row.length).toBeLessThanOrEqual(width);
    }
  }
});

test("wrapToRows always makes progress, even when a glyph is wider than the budget (#1002)", () => {
  // A width-2 glyph in a 1-column budget must not loop forever: it is emitted alone.
  const wide = String.fromCharCode(0x4e2d); // CJK: two display columns
  expect(wrapToRows(`${wide}ab`, 1)).toEqual([wide, "a", "b"]);
});

test("a cap guard that cannot clip keeps the body whole (#726)", () => {
  const lines = ["a", "b", "c"];
  expect(capLiveLines(lines, Number.NaN)).toEqual(lines);
  expect(capLiveLines(lines, 1)).toHaveLength(2);
});

test("the cap never clips a refused tool, an error, its hint or a notice (#726, I-11)", () => {
  // The renderer emits the real glyphs; the test asserts through it, not through a copy.
  const view: TimelineView = {
    state: { kind: "streaming", partial: "" },
    turn: {
      id: "t1",
      prompt: "audit this folder",
      status: "running",
      entries: [
        { kind: "tool", callId: "c1", name: "run_command", arguments: JSON.stringify({ command: "cat ~/.codex/auth.json" }), status: "failed" },
        { kind: "error", message: "hard-block: read outside cwd refused", hint: "move the file inside the workspace" },
        { kind: "notice", message: "sandbox_required_for_shell" },
        ...Array.from({ length: 400 }, (_, index) => ({ kind: "reasoning" as const, text: `reasoning line ${index}` })),
      ],
    },
    status: { model: "p/m1", mode: "ask" },
    expanded: { reasoning: true },
  };
  const body = renderTimeline(view, WIDTH);
  const clipped = capLiveLines(
    body,
    18,
    (line) => (/\u2717/.test(line) ? 0 : /(\u2192|\u00b7)/.test(line) ? 1 : -1),
  );
  const text = clipped.join("\n");
  // The evidence that the two dangerous calls were refused is still on screen.
  expect(text).toContain("auth.json");
  expect(text).toContain("hard-block: read outside cwd refused");
  expect(text).toContain("move the file inside the workspace");
  expect(text).toContain("sandbox_required_for_shell");
  expect(clipped.length).toBeLessThanOrEqual(18);
  expect(clipped.filter((line) => /^\u2026 \d+ lines above$/.test(line.trim()))).toHaveLength(1);
});
test("pinned lines never push the body past the budget (#726)", () => {
  // 0 survives first (a refusal), 1 is its body, -1 is ordinary content.
  const priority = (line: string): number =>
    line.trimStart().startsWith("REFUSED") ? 0 : line.trimStart().startsWith("BODY") ? 1 : -1;
  const reasoning = Array.from({ length: 300 }, (_, index) => `    reasoning line ${index}`);
  for (const pinned of [0, 1, 5, 17, 18, 300]) {
    const body = [
      ...Array.from({ length: pinned }, (_, index) => `  REFUSED tool ${index}`),
      ...Array.from({ length: pinned }, (_, index) => `  BODY denial reason ${index}`),
      ...reasoning,
    ];
    for (const budget of [3, 6, 18]) {
      const clipped = capLiveLines(body, budget, priority);
      expect(clipped.length).toBeLessThanOrEqual(budget);
      // The newest refusal survives whenever one fits.
      if (pinned > 0 && budget > 2) expect(clipped.join("\n")).toContain(`REFUSED tool ${pinned - 1}`);
    }
  }
});
test("a cap with everything pinned still reports how many were dropped (#726)", () => {
  const priority = (): number => 0;
  const clipped = capLiveLines(["  one", "  two", "  three"], 2, priority);
  expect(clipped.length).toBeLessThanOrEqual(2);
  expect(clipped.join("\n")).toContain("three");
  expect(clipped.join("\n")).toMatch(/\u2026 \d+ lines above/);
});

test("estimateRows and frameRows price wrapped text, not entries (#726)", () => {
  // One logical line that wraps to three rows is three rows of frame.
  expect(estimateRows("a".repeat(30), 10)).toBe(3);
  expect(estimateRows("", 10)).toBe(1);
  expect(estimateRows("a\nb", 10)).toBe(2);
  // A mixed frame: two wrapped text parts, one fixed count (box borders and label).
  expect(frameRows(["x".repeat(40), 2, "y"], 10)).toBe(4 + 2 + 1);
  expect(frameRows([], 10)).toBe(0);
});

test("the approval takeover is reserved so the question cannot scroll away (#726)", () => {
  // A short question costs the chrome plus one row; a long one wraps and is counted as such.
  expect(approvalRows("allow run_command: rm -rf build?", WIDTH)).toBe(5);
  expect(approvalRows("a".repeat(400), WIDTH)).toBe(8);
  // The composer collapses line breaks, so a batch reads as one long line that wraps.
  expect(approvalRows(Array.from({ length: 6 }, (_, index) => `attachment ${index}: C:/very/long/path/to/an/image/file/number/${index}.png`).join("\n"), WIDTH)).toBe(8);
  // A diff-bearing approval appends " · tab shows diff" to the same row the composer wraps,
  // so a prompt in the 101-116 band at 120 columns costs one row more.
  expect(approvalRows("b".repeat(107), WIDTH)).toBe(5);
  expect(approvalRows("b".repeat(107), WIDTH, true)).toBe(6);
  const budget = liveAreaBudget(ROWS, { composerLines: approvalRows("allow run_command: rm -rf build?", WIDTH), statusLines: 1, toastLines: 0, extraLines: 0 });
  const view: TimelineView = {
    ...reasoningView(300),
    state: { kind: "approval", question: "allow run_command: rm -rf build?" },
  };
  const zones = renderTimelineZones(view, WIDTH, budget);
  const frame = [...zones.timeline, ...zones.composer, ...zones.status];
  expect(frameOverflowsViewport(frame, ROWS)).toBe(false);
  // The composer keeps its two lines (question and answer hint) after the cap.
  expect(zones.composer).toHaveLength(2);
  expect(zones.composer.join("\n")).toContain("allow run_command");
});

test("a 300-delta stream never produces a frame taller than the viewport (#726)", () => {
  const budget = liveAreaBudget(ROWS, { composerLines: COMPOSER_ROWS, statusLines: 1, toastLines: 0, extraLines: 0 });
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

test("the busy frame fits the terminal with both thinking bodies and committed history (#726)", async () => {
  // four terminal shapes, each measured on the real frame the app draws
  // The guarantee the roadmap asks for, measured on the frame the app really draws: reasoning
  // and answer streams both inside the thinking box, committed history above the live area.
  for (const [columns, rows] of [[120, 24], [80, 24], [120, 40], [80, 40]] as const) {
    const session = new LiveSession(300, 300);
    const park = new TurnGate();
    session.park = park;
    const cwd = mkdtempSync(join(tmpdir(), "astro-tui-live-area-"));
    const instance = render(<TuiApp session={session} cwd={cwd} branch="main" />);
    Object.defineProperty(instance.stdout, "columns", { get: () => columns, configurable: true });
    Object.defineProperty(instance.stdout, "rows", { get: () => rows, configurable: true });
    instance.stdout.emit("resize");
    try {
      instance.stdin.write("por que o frame pisca");
      instance.stdin.write("\r");
      await waitFor(() => park.parked === 1, `turn parked at ${columns}x${rows}`, 20_000);
      // ctrl+t reveals both bodies; the cap then keeps only the tail it can afford,
      // so the marker is the proof the budget was really exercised (#729).
      await new Promise((resolve) => setTimeout(resolve, 150));
      instance.stdin.write("\u0014");
      await waitFor(
        () => (instance.lastFrame() ?? "").includes("lines above"),
        `live body capped at ${columns}x${rows}`,
        20_000,
      );
      // #784: only the dynamic frame is bounded by the viewport; the debug frame also carries the <Static> scrollback.
      const dynamic = dynamicLinesOf(instance.lastFrame() ?? "", "por que o frame pisca");
      expect(frameOverflowsViewport(dynamic, rows)).toBe(false);
      expect(dynamic.length).toBeLessThanOrEqual(rows);
      park.release();
      await waitFor(() => (instance.lastFrame() ?? "").includes("eco:por que o frame pisca"), "turn answered");
    } finally {
      instance.unmount();
    }
  }
}, 120_000);

test("the busy frame the app really draws fits the terminal, reasoning stream included (#726)", async () => {
  const session = new LiveSession(200);
  const park = new TurnGate();
  session.park = park;
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-live-area-"));
  const instance = render(<TuiApp session={session} cwd={cwd} />);
  Object.defineProperty(instance.stdout, "columns", { get: () => WIDTH, configurable: true });
  Object.defineProperty(instance.stdout, "rows", { get: () => ROWS, configurable: true });
  instance.stdout.emit("resize");
  try {
    instance.stdin.write("por que o frame pisca");
    instance.stdin.write("\r");
    await waitFor(() => park.parked === 1, "turn parked", 20_000);
    // ctrl+t reveals the reasoning body; collapsed it is one line (#729).
    await new Promise((resolve) => setTimeout(resolve, 150));
    instance.stdin.write("\u0014");
    await waitFor(() => (instance.lastFrame() ?? "").includes("linha 199"), "live reasoning streamed into the frame");
    const frame = instance.lastFrame() ?? "";
    // The composer and the status line are still below the timeline, and the whole
    // frame — thinking box included — fits the terminal.
    expect(frame).toContain("ctrl+t thinking");
    expect(frame).toMatch(/\bask$/m);
    // #784: the viewport bounds the dynamic frame, not the <Static> scrollback the debug frame also carries.
    const dynamic = dynamicLinesOf(frame, "por que o frame pisca");
    expect(dynamic.length).toBeLessThanOrEqual(ROWS);
    expect(frameOverflowsViewport(dynamic, ROWS)).toBe(false);
    expect(frame).toContain("lines above");
    park.release();
  } finally {
    instance.unmount();
  }
}, 20_000);

// ---------------------------------------------------------------------------
// #784 — the live-area budget prices only the dynamic chrome. Ink bounds the
// dynamic frame alone against the viewport (`staticOutput` is separate), so the
// committed <Static> scrollback is terminal scrollback and must not shrink the
// live zone; the bypass banner is part of the dynamic frame and must be priced.
// ---------------------------------------------------------------------------

/**
 * The dynamic frame of a debug render: ink-testing-library concatenates the
 * accumulated <Static> output and the dynamic frame, and only the dynamic part is
 * what Ink bounds by the viewport. The live zone starts at its `… N lines above`
 * marker when capped (the `▌ prompt` row is the first line the cap drops), or at
 * the `▌ prompt` row when the body fits; when the zone is dropped (#784) the
 * dynamic frame starts at the banner or the composer border.
 */
function dynamicLinesOf(frame: string, prompt: string): string[] {
  const lines = frame.replace(/\n$/, "").split("\n");
  const live = lines.findIndex((line) => line.includes(`▌ ${prompt}`) || /^… \d+ lines above/.test(line.trim()));
  if (live !== -1) return lines.slice(live);
  const chrome = lines.findIndex((line) => line.includes("bypass active") || line.startsWith("╭"));
  return chrome === -1 ? lines : lines.slice(chrome);
}

/** Turn 1 commits a long answer into the <Static>; from `streamFromCall` on, turns stream and park. */
class TwoTurnSession implements ChatSession {
  model = "p/m1";
  calls = 0;
  park: TurnGate | undefined;
  constructor(private readonly mode: "ask" | "bypass", private readonly streamFromCall = 2) {}
  async send(
    prompt: string,
    signal?: AbortSignal,
    _onToken?: (text: string) => void,
    _attachments?: Parameters<ChatSession["send"]>[3],
    turn?: SendTurnOptions,
  ): Promise<TurnResult> {
    void signal;
    this.calls += 1;
    const at = new Date().toISOString();
    if (this.calls < this.streamFromCall) {
      return result(Array.from({ length: 40 }, (_, index) => `eco linha ${index} do turno longo`).join("\n"));
    }
    for (let index = 0; index < 40; index++) {
      const event: TurnEvent = { kind: "answer.delta", turnId: "t", text: `resposta numero ${index} da resposta longa\n`, at };
      turn?.observer?.(event);
    }
    if (this.park !== undefined) await this.park.enter();
    return result(`eco:${prompt}`);
  }
  compact(): Promise<string> { return Promise.resolve("unused"); }
  clear(): Promise<void> { return Promise.resolve(); }
  resume(): Promise<void> { return Promise.resolve(); }
  setModel(ref: string): string { this.model = ref; return ref; }
  listModels(): string[] { return ["p/m1"]; }
  permissionMode(): "ask" | "bypass" { return this.mode; }
  providerName(): string { return "p"; }
  snapshot(): ReturnType<ChatSession["snapshot"]> {
    return { id: "s1", startedAt: new Date().toISOString(), model: "p/m1", messages: [], turns: 0, tokensIn: 10, tokensOut: 5, costUsd: 0.001 };
  }
  listProviders(): ProviderInfo[] {
    return [{ name: "p", kind: "openai-compat", credentialRef: "KEY", quotaDomain: "p", models: ["m1"] }];
  }
  setProvider(name: string): string { return name; }
  close(): Promise<void> { return Promise.resolve(); }
}

function render784(session: TwoTurnSession, columns: number, rows: number) {
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-784-"));
  const instance = render(<TuiApp session={session} cwd={cwd} branch="main" />);
  Object.defineProperty(instance.stdout, "columns", { get: () => columns, configurable: true });
  Object.defineProperty(instance.stdout, "rows", { get: () => rows, configurable: true });
  instance.stdout.emit("resize");
  return instance;
}

test("committed scrollback does not collapse the live zone to the marker (#784)", async () => {
  const session = new TwoTurnSession("ask");
  const park = new TurnGate();
  session.park = park;
  const instance = render784(session, 80, 24);
  try {
    instance.stdin.write("primeiro");
    instance.stdin.write("\r");
    await waitFor(() => (instance.lastFrame() ?? "").includes("eco linha 39"), "turn 1 committed", 20_000);
    instance.stdin.write("segundo");
    instance.stdin.write("\r");
    await waitFor(() => park.parked === 1, "turn 2 parked", 20_000);
    await new Promise((resolve) => setTimeout(resolve, 150));
    const dynamic = dynamicLinesOf(instance.lastFrame() ?? "", "segundo");
    // The streaming answer and the activity line stay on screen.
    expect(dynamic.join("\n")).toContain("resposta numero 39");
    expect(dynamic.join("\n")).toContain("▸ responding");
    expect(dynamic.length).toBeLessThanOrEqual(24);
  } finally {
    instance.unmount();
  }
}, 30_000);

test("the bypass banner is priced, so the dynamic frame never exceeds the viewport (#784)", async () => {
  for (const [columns, rows] of [[80, 24], [60, 24], [80, 40]] as const) {
    const session = new TwoTurnSession("bypass", 1);
    const park = new TurnGate();
    session.park = park;
    const instance = render784(session, columns, rows);
    try {
      instance.stdin.write("oi");
      instance.stdin.write("\r");
      await waitFor(() => park.parked === 1, `turn parked at ${columns}x${rows}`, 20_000);
      await new Promise((resolve) => setTimeout(resolve, 150));
      const frame = instance.lastFrame() ?? "";
      expect(frame).toContain("bypass active");
      const dynamic = dynamicLinesOf(frame, "oi");
      expect(dynamic.length).toBeLessThanOrEqual(rows);
      expect(frameOverflowsViewport(dynamic, rows)).toBe(false);
      park.release();
    } finally {
      instance.unmount();
    }
  }
}, 60_000);

test("long session + bypass + queue at 80x24: live answer visible and frame fits (#784)", async () => {
  const session = new TwoTurnSession("bypass");
  const park = new TurnGate();
  session.park = park;
  const instance = render784(session, 80, 24);
  try {
    instance.stdin.write("primeiro");
    instance.stdin.write("\r");
    await waitFor(() => (instance.lastFrame() ?? "").includes("eco linha 39"), "turn 1 committed", 20_000);
    instance.stdin.write("segundo");
    instance.stdin.write("\r");
    await waitFor(() => park.parked === 1, "turn 2 parked", 20_000);
    instance.stdin.write("na fila");
    instance.stdin.write("\r");
    await waitFor(() => (instance.lastFrame() ?? "").includes("queue: 1 queued"), "queue notice", 20_000);
    await new Promise((resolve) => setTimeout(resolve, 150));
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("queue: 1 queued");
    expect(frame).toContain("bypass active");
    const dynamic = dynamicLinesOf(frame, "segundo");
    expect(dynamic.join("\n")).toContain("resposta numero 39");
    expect(dynamic.length).toBeLessThanOrEqual(24);
    park.release();
  } finally {
    instance.unmount();
  }
}, 30_000);

test("when the dynamic chrome alone fills the viewport the live zone is dropped (#784)", async () => {
  const session = new TwoTurnSession("bypass", 1);
  const park = new TurnGate();
  session.park = park;
  const instance = render784(session, 80, 8);
  try {
    instance.stdin.write("oi");
    instance.stdin.write("\r");
    await waitFor(() => park.parked === 1, "turn parked", 20_000);
    await new Promise((resolve) => setTimeout(resolve, 150));
    const frame = instance.lastFrame() ?? "";
    // Contract in viewport.ts: no marker-only live zone when the chrome fills the terminal.
    expect(frame).not.toContain("lines above");
    expect(frame).toContain("bypass active");
    expect(frame).toContain("❯");
    park.release();
  } finally {
    instance.unmount();
  }
}, 30_000);

test("the hidden-history marker is priced as live chrome, so the dynamic frame still fits (#908)", async () => {
  // 80x24 with historyLimit=4: welcome + 3 turns × 2 entries = 7 committed entries -> hidden = 3.
  // With a full live zone, an unpriced marker pushes the dynamic frame to 25 rows > 24 viewport.
  const session = new TwoTurnSession("ask", 4);
  const park = new TurnGate();
  session.park = park;
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-908-"));
  const instance = render(<TuiApp session={session} cwd={cwd} historyLimit={4} />);
  Object.defineProperty(instance.stdout, "columns", { get: () => 80, configurable: true });
  Object.defineProperty(instance.stdout, "rows", { get: () => 24, configurable: true });
  instance.stdout.emit("resize");
  try {
    instance.stdin.write("m1");
    instance.stdin.write("\r");
    await waitFor(() => (instance.lastFrame() ?? "").includes("eco linha 39"), "turn 1 committed", 20_000);
    // entries after turn 2: 5 -> hidden 1; after turn 3: 7 -> hidden 3
    instance.stdin.write("m2");
    instance.stdin.write("\r");
    await waitFor(() => (instance.lastFrame() ?? "").includes("… 1 earlier messages"), "turn 2 committed", 20_000);
    instance.stdin.write("m3");
    instance.stdin.write("\r");
    await waitFor(() => (instance.lastFrame() ?? "").includes("… 3 earlier messages"), "turn 3 committed", 20_000);
    instance.stdin.write("m4");
    instance.stdin.write("\r");
    await waitFor(() => park.parked === 1, "turn 4 parked", 20_000);
    await new Promise((resolve) => setTimeout(resolve, 150));
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("… 3 earlier messages");
    // The marker is the first line of the dynamic frame; everything from it down is what
    // Ink bounds by the viewport (#784: the debug frame also carries the <Static> scrollback).
    const lines = frame.replace(/\n$/, "").split("\n");
    const markerAt = lines.findIndex((line) => /^… \d+ earlier messages/.test(line.trim()));
    expect(markerAt).toBeGreaterThanOrEqual(0);
    const dynamic = lines.slice(markerAt);
    expect(dynamic.length).toBeLessThanOrEqual(24);
    expect(frameOverflowsViewport(dynamic, 24)).toBe(false);
    park.release();
  } finally {
    instance.unmount();
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30_000);

test("composerChromeRows prices the cursor, the suggestion prefix and the wrapped hint (#784)", () => {
  const width = 40;
  const boxWidth = width - 4; // borders + paddingX
  // One input row + one hint row, on top of the fixed box chrome (margin + two borders).
  const base = COMPOSER_ROWS - 2 + 1 + estimateRows(composerHint(false), width);
  // The last input row fills the box minus the `❯ ` mark; the inverse cursor adds one column and wraps it.
  const full = "a".repeat(boxWidth - 3);
  expect(composerChromeRows(full, false, [], { start: 0, end: 0 }, width)).toBe(base + 1);
  // A suggestion whose bare text fits still wraps once the two-column prefix is drawn.
  const near = "s".repeat(width - 1);
  expect(composerChromeRows("", false, [near], { start: 0, end: 1 }, width)).toBe(base + 2);
  // The busy hint is longer than the idle one and wraps at 40 columns.
  expect(estimateRows(composerHint(true), width)).toBeGreaterThan(estimateRows(composerHint(false), width));
});

