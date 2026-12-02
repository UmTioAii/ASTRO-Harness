import { expect, test } from "bun:test";
import { render } from "ink-testing-library";
import type { SendTurnOptions, TurnResult } from "../src/chat/agent-session";
import type { ChatSession } from "../src/chat/repl";
import type { TurnEvent } from "../src/chat/turn-events";
import { TuiApp } from "../src/tui/app";
import { createApprovalBridge } from "../src/tui/approvals";
import { cellWidth, displayWidth, isAmbiguous } from "../src/tui/timeline";
import { TurnGate, waitFor } from "./helpers/wait";

/** A fixed cwd: the frame prints it, and a random path would make the report useless. */
const CWD = "/tmp/astro";
const at = (): string => new Date().toISOString();

class ParkedSession implements ChatSession {
  model = "p/m1";
  sent: string[] = [];
  /** When set, the turn parks here so the in-flight frame stays observable (#628). */
  gate: TurnGate | undefined;
  /** When set, the running tool asks for approval and the turn waits on the bridge. */
  bridge: ReturnType<typeof createApprovalBridge> | undefined;
  async send(prompt: string, _signal?: AbortSignal, _onToken?: (text: string) => void, _attachments?: unknown, turn?: SendTurnOptions): Promise<TurnResult> {
    void _signal; void _onToken; void _attachments;
    this.sent.push(prompt);
    turn?.observer?.({ kind: "tool.start", turnId: "t", callId: "c1", name: "run_command", arguments: JSON.stringify({ command: "bun test" }), at: at() });
    if (this.bridge !== undefined) await this.bridge.approveTool({ name: "run_command", action: "shell", mode: "ask" });
    if (this.gate !== undefined) await this.gate.enter();
    return {
      final: `eco:${prompt}`, model: "p/m1", steps: 1, tokensIn: 10, tokensOut: 5, costUsd: 0.001,
      totalTokensIn: 10, totalTokensOut: 5, totalCostUsd: 0.001,
      contextTokens: 10, contextLimit: 100, contextRatio: 0.1, warning: false, trimmed: false,
    };
  }
  compact(): Promise<string> { return Promise.resolve("unused"); }
  clear(): void {}
  resume(): void {}
  setModel(ref: string): string { this.model = ref; return ref; }
  listModels(): string[] { return ["p/m1"]; }
  permissionMode(): "ask" { return "ask"; }
  providerName(): string { return "p"; }
  listProviders(): { name: string; kind: string; credentialRef?: string; quotaDomain: string; models: string[] }[] {
    return [{ name: "p", kind: "openai-compat", credentialRef: "KEY", quotaDomain: "p", models: ["m1"] }];
  }
  setProvider(name: string): string { return name; }
  close(): void {}
  snapshot(): ReturnType<ChatSession["snapshot"]> {
    return { id: "s1", startedAt: new Date().toISOString(), model: "p/m1", messages: [], turns: 0, tokensIn: 10, tokensOut: 5, costUsd: 0.001 };
  }
}

/**
 * Width the terminal really uses: Ink lays the East-Asian-Ambiguous glyphs out as one
 * column, while the renderer's own `displayWidth` counts them as two for clipping. A guard
 * that asserted the renderer's number would report every composer row one column over (#751),
 * so it re-prices each character with the renderer's rule and then gives back the column Ink
 * draws. The glyph rule comes from `src/tui/timeline.ts` itself, never a second copy.
 */
function inkWidth(text: string): number {
  let total = 0;
  for (const char of text) total += cellWidth(char) - (isAmbiguous(char) ? 1 : 0);
  return total;
}

/**
 * Rows this guard can price. Two families are excluded, both for a harness reason rather than a
 * product one: the identity line and the wordmark live in `<Static>`, which ink-testing-library
 * prints once at its default 100 columns before the test resizes the stream, so at 40 they
 * carry pre-resize text. In production `useWindowSize` reports the real width at mount, so
 * they are clipped there. The wordmark is also documented as never clipped (ADR-0035).
 */
function printableRows(rows: readonly string[]): string[] {
  // The wordmark row is made only of block and space characters; the identity line starts
  // with the product name. Everything else is product output this guard can price.
  return rows.filter((row) => !row.startsWith("astro") && !/^[\s\u2580\u2584\u2588\u2590\u258c\u2591\u2592\u2593]*$/.test(row));
}

/** The frame as one line: a wrapped question still reads as one sentence. */
function oneLine(rows: readonly string[]): string {
  return rows.join(" ").replace(/\s+/g, " ");
}

/**
 * True when the frame carries a line that spans the whole terminal. The composer border is
 * drawn at exactly the measured width, so this is the readiness gate: a frame captured before
 * the `resize` lands (ink-testing-library defaults to 100 columns) can never be priced under a
 * width label it does not have.
 */
function spansWidth(frame: string, width: number): boolean {
  return frame.split("\n").some((line) => inkWidth(line) === width || displayWidth(line) === width);
}

/** Rows the app really draws, with the composer and the status line settled. */
async function rows(width: number, prompt?: string): Promise<string[]> {
  const session = new ParkedSession();
  const gate = new TurnGate();
  session.gate = gate;
  const bridge = createApprovalBridge();
  session.bridge = bridge;
  const instance = render(<TuiApp session={session} cwd={CWD} branch="main" approvals={bridge} />);
  Object.defineProperty(instance.stdout, "columns", { get: () => width, configurable: true });
  Object.defineProperty(instance.stdout, "rows", { get: () => 60, configurable: true });
  instance.stdout.emit("resize");
  try {
    await waitFor(() => spansWidth(instance.lastFrame() ?? "", width), "frame at the requested width");
    await waitFor(() => (instance.lastFrame() ?? "").includes("enter envia"), "composer ready");
    if (prompt !== undefined) {
      instance.stdin.write(prompt);
      instance.stdin.write("\r");
      await waitFor(() => (instance.lastFrame() ?? "").includes("enter responde"), "approval question on screen");
      // The question owns the composer while the timeline keeps running: that is the row
      // the issue asks to keep in place, so the frame is read exactly here.
      const frame = (instance.lastFrame() ?? "").split("\n");
      bridge.answer("a");
      await waitFor(() => gate.parked === 1, "turn parked after the approval");
      gate.release();
      await waitFor(() => (instance.lastFrame() ?? "").includes("eco:"), "turn answered");
      await waitFor(() => (instance.lastFrame() ?? "").includes("modo: ask"), "status line settled");
      void frame;
      return frame;
    }
    await waitFor(() => (instance.lastFrame() ?? "").includes("modo: ask"), "status line settled");
    return (instance.lastFrame() ?? "").split("\n");
  } finally {
    void bridge.approveTool({ name: "run_command", action: "shell", mode: "ask" });
    instance.unmount();
  }
}

/** Every width the issue asks for, plus the band above 120 that the report measured by hand. */
const WIDTHS = [40, 60, 80, 100, 120, 140, 160, 200];

test("no rendered line exceeds the terminal width (#751)", async () => {
  for (const width of WIDTHS) {
    const drawn = printableRows(await rows(width));
    expect(drawn.length, `rows at ${width}`).toBeGreaterThan(0);
    for (const row of drawn) {
      expect(inkWidth(row), `@${width}: ${row}`).toBeLessThanOrEqual(width);
    }
  }
}, 180_000);

test("the approval row keeps its own place inside the terminal width (#751)", async () => {
  for (const width of WIDTHS) {
    const drawn = printableRows(await rows(width, "oi"));
    expect(oneLine(drawn).includes("enter responde"), `approval hint at ${width}`).toBe(true);
    for (const row of drawn) {
      expect(inkWidth(row), `@${width}: ${row}`).toBeLessThanOrEqual(width);
    }
  }
}, 180_000);

test("a long user line is clipped to the terminal width (#751)", async () => {
  // `<Static>` prints once, so the entry has to be created after the resize lands: this is
  // the production path, where `useWindowSize` already reports the real width at mount.
  const prompt = "uma linha de prompt deliberadamente longa para estourar quarenta colunas";
  const drawn = printableRows(await rows(40, prompt));
  const echoed = drawn.filter((line) => line.startsWith("> "));
  expect(echoed.length, "prompt line at 40").toBeGreaterThan(0);
  for (const line of echoed) {
    // The echoed prompt carries no ambiguous glyph, so both conventions agree here.
    expect(displayWidth(line), `@40: ${line}`).toBeLessThanOrEqual(40);
  }
}, 60_000);

test("the guard measures with the renderer's own glyph rule (#751)", async () => {
  // Parity: the guard must not carry its own copy of the glyph sets, or a renderer change
  // would drift one and not the other. Every glyph Ink draws narrower than the renderer
  // counts is priced one column less by `inkWidth` than by `displayWidth`.
  for (const char of ["\u00b7", "\u2022", "\u2026", "\u2192", "\u25b8", "\u2580", "\u2588", "\u2713", "\u2717", "\u276f"]) {
    expect(isAmbiguous(char), char).toBe(true);
    expect(displayWidth(char) - inkWidth(char), char).toBe(1);
  }
  // A glyph the renderer counts as wide is two columns in both conventions.
  expect(displayWidth("\u4e2d")).toBe(inkWidth("\u4e2d"));
  // And an ordinary character is one column in both.
  expect(displayWidth("a")).toBe(inkWidth("a"));
});