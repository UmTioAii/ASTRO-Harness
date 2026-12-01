import { expect, test } from "bun:test";
import { render } from "ink-testing-library";
import type { TurnResult } from "../src/chat/agent-session";
import type { ChatSession } from "../src/chat/repl";
import { TuiApp } from "../src/tui/app";
import { displayWidth } from "../src/tui/timeline";
import { waitFor } from "./helpers/wait";

class ParkedSession implements ChatSession {
  model = "p/m1";
  sent: string[] = [];
  async send(prompt: string): Promise<TurnResult> {
    this.sent.push(prompt);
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
 * Rows whose width is unambiguous: `displayWidth` counts the East-Asian-Ambiguous glyphs the
 * composer mark and the tool glyphs use as two columns, while Ink lays them out as one, so
 * those rows are excluded from this guard and tracked separately (#751).
 */
const AMBIGUOUS = /[·•…→▸▀▄█✓✔✗❯]/;

/** Rows of the committed scrollback plus the identity line: what `EntryLine` prints. */
async function plainRows(width: number): Promise<string[]> {
  const instance = render(<TuiApp session={new ParkedSession()} cwd="/tmp/astro" branch="main" />);
  Object.defineProperty(instance.stdout, "columns", { get: () => width, configurable: true });
  Object.defineProperty(instance.stdout, "rows", { get: () => 60, configurable: true });
  instance.stdout.emit("resize");
  try {
    await waitFor(() => (instance.lastFrame() ?? "").includes("enter envia"), "composer ready");
    await new Promise((resolve) => setTimeout(resolve, 120));
    return (instance.lastFrame() ?? "").split("\n").filter((line) => !AMBIGUOUS.test(line));
  } finally {
    instance.unmount();
  }
}

test("no plain rendered line exceeds the terminal width (#751)", async () => {
  for (const width of [40, 60, 80, 100, 120]) {
    const rows = await plainRows(width);
    expect(rows.length, `rows at ${width}`).toBeGreaterThan(0);
    for (const row of rows) {
      expect(displayWidth(row), `@${width}: ${row}`).toBeLessThanOrEqual(width);
    }
  }
}, 120_000);

test("a long user line is clipped to the terminal width (#751)", async () => {
  // `<Static>` prints once, so the entry has to be created after the resize lands: this is
  // the production path, where `useWindowSize` already reports the real width at mount.
  const instance = render(<TuiApp session={new ParkedSession()} cwd="/tmp/astro" branch="main" />);
  Object.defineProperty(instance.stdout, "columns", { get: () => 40, configurable: true });
  Object.defineProperty(instance.stdout, "rows", { get: () => 60, configurable: true });
  instance.stdout.emit("resize");
  try {
    await waitFor(() => (instance.lastFrame() ?? "").includes("enter envia"), "composer ready");
    const prompt = "uma linha de prompt deliberadamente longa para estourar quarenta colunas";
    instance.stdin.write(prompt);
    instance.stdin.write("\r");
    await waitFor(() => (instance.lastFrame() ?? "").includes("eco:"), "turn answered");
    await new Promise((resolve) => setTimeout(resolve, 120));
    const echoed = (instance.lastFrame() ?? "").split("\n").filter((line) => line.startsWith("> "));
    expect(echoed.length, "prompt line at 40").toBeGreaterThan(0);
    for (const line of echoed) {
      expect(displayWidth(line), `@40: ${line}`).toBeLessThanOrEqual(40);
    }
  } finally {
    instance.unmount();
  }
}, 30_000);