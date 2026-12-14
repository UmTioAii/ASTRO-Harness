import { expect, test } from "bun:test";
import { render } from "ink-testing-library";
import type { SendTurnOptions, TurnResult } from "../src/chat/agent-session";
import type { ChatSession } from "../src/chat/repl";
import { TuiApp, WELCOME } from "../src/tui/app";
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
      contextTokens: 10, contextLimit: 100, contextRatio: 0.1, warning: false, trimmed: false, servedModels: [],
    };
  }
  compact(): Promise<string> { return Promise.resolve("unused"); }
  clear(): Promise<void> { return Promise.resolve(); }
  resume(): Promise<void> { return Promise.resolve(); }
  setModel(ref: string): string { this.model = ref; return ref; }
  listModels(): string[] { return ["p/m1"]; }
  permissionMode(): "ask" { return "ask"; }
  providerName(): string { return "p"; }
  listProviders(): { name: string; kind: string; credentialRef?: string; quotaDomain: string; models: string[] }[] {
    return [{ name: "p", kind: "openai-compat", credentialRef: "KEY", quotaDomain: "p", models: ["m1"] }];
  }
  setProvider(name: string): string { return name; }
  close(): Promise<void> { return Promise.resolve(); }
  snapshot(): ReturnType<ChatSession["snapshot"]> {
    return { id: "s1", startedAt: new Date().toISOString(), model: "p/m1", messages: [], turns: 0, tokensIn: 10, tokensOut: 5, costUsd: 0.001 };
  }
}

/**
 * Width the terminal really uses. Ink lays East-Asian-Ambiguous glyphs out as one column
 * (`string-width` 8 with `ambiguousIsNarrow`), while the renderer's `displayWidth` counts them
 * as two for its clipping budget. The issue's acceptance criterion is what the terminal draws,
 * so this guard prices with Ink's measure and gives back the column the renderer reserved.
 * `ADR-0035` defines the convention and its residual limitation; the glyph rule itself is
 * imported from the renderer, never copied here.
 */
function inkWidth(text: string): number {
  let total = 0;
  for (const char of text) total += cellWidth(char) - (isAmbiguous(char) ? 1 : 0);
  return total;
}

/**
 * The composer is the last rounded box in the frame: F7 (#849) tool containers draw the
 * same `╭`/`╰` borders in the timeline above it, so the first match is no longer the composer.
 */
function composerTop(lines: readonly string[]): number {
  for (let index = lines.length - 1; index >= 0; index--) {
    if (lines[index]!.startsWith("\u256d")) return index;
  }
  return -1;
}

function composerBottom(lines: readonly string[]): number {
  const top = composerTop(lines);
  return top < 0 ? -1 : lines.findIndex((line, index) => index > top && line.startsWith("\u2570"));
}

/**
 * Rows this guard can price. `WELCOME` is the one exclusion, for a harness reason rather than a
 * product one: it is an info entry in `<Static>`, which ink-testing-library prints once at its
 * default 100 columns before the test resizes the stream, so at 40 it carries pre-resize text.
 * In production `useWindowSize` reports the real width at mount. The exclusion names the row
 * exactly, never a prefix, so a product row that happens to start with the product name is
 * still priced. The wordmark is the live identity zone and does resize, so it is priced.
 */
function printableRows(lines: readonly string[]): string[] {
  return lines.filter((line) => line !== WELCOME);
}

/**
 * True once the composer border is drawn at exactly the requested width. The border is the one
 * row drawn at the measured width, so this is the readiness gate: a frame captured before the
 * `resize` lands (ink-testing-library defaults to 100 columns) can never be priced under a
 * width label it does not have.
 */
function borderNear(frame: string, width: number): boolean {
  const lines = frame.split("\n");
  const top = composerTop(lines);
  return top >= 0 && displayWidth(lines[top]!) === width;
}

interface FrameOptions {
  /** Text typed into the composer and submitted, leaving a turn in flight. */
  prompt?: string;
  /** Text typed into the composer and left unsubmitted, so the input row is measured. */
  typed?: string;
}

/** Rows the app really draws, with the composer and the status line settled. */
async function rows(width: number, options: FrameOptions = {}): Promise<string[]> {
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
    await waitFor(
      () => borderNear(instance.lastFrame() ?? "", width),
      `frame at ${width} columns`,
      15_000,
      () => {
        const frame = instance.lastFrame() ?? "";
        const top = composerTop(frame.split("\n"));
        return top < 0 ? "no composer border" : `composer border is ${displayWidth(frame.split("\n")[top]!)} columns`;
      },
    );
    if (options.typed !== undefined) {
      instance.stdin.write(options.typed);
      await waitFor(() => (instance.lastFrame() ?? "").includes(options.typed!), "typed text on the input row");
    }
    if (options.prompt !== undefined) {
      instance.stdin.write(options.prompt);
      instance.stdin.write("\r");
      // Read the approval frame only once it has settled. `<Static>` output is appended
      // asynchronously, so a frame captured the moment the question appears can show the
      // composer above rows that belong above it — an intermediate state, not a zone move.
      // Stability is measured on structure (composer index and row count), never on content:
      // a real zone move settles into a stable *wrong* order and still fails the assertions.
      let signature = "";
      let stable = 0;
      await waitFor(
        () => {
          const lines = (instance.lastFrame() ?? "").split("\n");
          const top = composerTop(lines);
          const next = `${top}/${lines.length}`;
          stable = next === signature ? stable + 1 : 0;
          signature = next;
          return top >= 0 && stable >= 3 && lines.join("\n").includes("enter answers");
        },
        `approval frame settled @${width}`,
      );
      const frame = (instance.lastFrame() ?? "").split("\n");
      bridge.answer("a");
      await waitFor(() => gate.parked === 1, "turn parked after the approval");
      gate.release();
      await waitFor(() => (instance.lastFrame() ?? "").includes("eco:"), "turn answered");
      return frame;
    }
    return (instance.lastFrame() ?? "").split("\n");
  } finally {
    void bridge.approveTool({ name: "run_command", action: "shell", mode: "ask" });
    instance.unmount();
  }
}

/** Every width the issue asks for: the whole 40-200 band, boundaries included. */
const ALL_WIDTHS = Array.from({ length: 161 }, (_, index) => 40 + index);
/** The band boundaries plus the ends, for the slower approval frames. */
const EDGE_WIDTHS = [40, 59, 60, 79, 80, 119, 120, 199, 200];

test("no rendered line exceeds the terminal width (#751)", async () => {
  for (const width of ALL_WIDTHS) {
    const drawn = printableRows(await rows(width));
    expect(drawn.some((row) => row.trim() !== ""), `non-blank rows at ${width}`).toBe(true);
    for (const row of drawn) {
      expect(inkWidth(row), `@${width}: ${row}`).toBeLessThanOrEqual(width);
    }
  }
}, 300_000);

test("the approval question replaces the composer in place (#751)", async () => {
  for (const width of EDGE_WIDTHS) {
    const drawn = printableRows(await rows(width, { prompt: "oi" }));
    const top = composerTop(drawn);
    const bottom = composerBottom(drawn);
    expect(top, `composer top at ${width}`).toBeGreaterThanOrEqual(0);
    expect(bottom, `composer bottom at ${width}`).toBeGreaterThan(top);

    // The question and its hint live inside the box, not somewhere in the frame.
    const question = drawn.findIndex((row, index) => index > top && index < bottom && row.includes("run_command"));
    const hint = drawn.findIndex((row, index) => index > top && index < bottom && row.includes("enter answers"));
    expect(question, `question inside the box at ${width}`).toBeGreaterThan(top);
    expect(hint, `hint inside the box at ${width}`).toBeGreaterThan(top);

    // The live agent rows stay above the composer, and the status line stays below it: the
    // approval takeover moves no zone. Position is checked on the glyph rows; the prompt echo
    // is not part of the set, so a completion row under the box is never mistaken for a live
    // row, and the echo is still width-priced by the other tests. The frame is captured after
    // it settles, which is what makes an ordering assertion safe here at all.
    const live = drawn
      .map((row, index) => ({ row, index }))
      .filter(({ row }) => /[▸└├]/.test(row));
    expect(live.length, `live agent rows at ${width}`).toBeGreaterThan(1);
    for (const { row, index } of live) {
      expect(index, `live row "${row}" at ${width}`).toBeLessThan(top);
    }
    const lastNonEmpty = drawn.reduce((last, row, index) => (row.trim() === "" ? last : index), -1);
    expect(lastNonEmpty, `status line at ${width}`).toBeGreaterThan(bottom);

    for (const row of drawn) {
      expect(inkWidth(row), `@${width}: ${row}`).toBeLessThanOrEqual(width);
    }
  }
}, 180_000);

test("a typed input row stays inside the terminal width (#751)", async () => {
  for (const width of EDGE_WIDTHS) {
    const drawn = printableRows(await rows(width, { typed: "uma linha digitada no composer" }));
    const input = drawn.findIndex((row) => row.includes("uma linha digitada no composer"));
    expect(input, `input row at ${width}`).toBeGreaterThanOrEqual(0);
    // The idle composer keeps its zone too: the typed row and the hint sit inside the box.
    const top = composerTop(drawn);
    const bottom = composerBottom(drawn);
    expect(input, `input row inside the box at ${width}`).toBeGreaterThan(top);
    expect(input, `input row inside the box at ${width}`).toBeLessThan(bottom);
    // The idle hint is the composer's own line under the box, above the status line.
    const hint = drawn.findIndex((row) => row.includes("enter sends"));
    expect(hint, `idle hint below the box at ${width}`).toBeGreaterThan(bottom);
    const lastNonEmpty = drawn.reduce((last, row, index) => (row.trim() === "" ? last : index), -1);
    expect(hint, `idle hint above the status line at ${width}`).toBeLessThan(lastNonEmpty);
    for (const row of drawn) {
      expect(inkWidth(row), `@${width}: ${row}`).toBeLessThanOrEqual(width);
    }
  }
}, 120_000);

test("a long user prompt wraps in full at the terminal width, never clipped with … (#751, #1002)", async () => {
  // `<Static>` prints once, so the entry has to be created after the resize lands: this is
  // the production path, where `useWindowSize` already reports the real width at mount.
  const prompt = "uma linha de prompt deliberadamente longa para estourar quarenta colunas";
  const drawn = printableRows(await rows(40, { prompt }));
  const echoed = drawn.filter((line) => line.trimStart().startsWith("▌ "));
  // RED #1002: the prompt used to be one clipped line; it must wrap into several full rows.
  expect(echoed.length, "wrapped prompt rows at 40").toBeGreaterThan(1);
  for (const line of echoed) {
    // The bar is an ambiguous glyph; the conservative width model counts two columns.
    expect(displayWidth(line), `@40: ${line}`).toBeLessThanOrEqual(40);
  }
  const rebuilt = echoed.map((line) => line.trimStart().replace(/^▌ /, "")).join(" ");
  expect(rebuilt).not.toContain("…");
  expect(rebuilt).toBe(prompt);
}, 60_000);
