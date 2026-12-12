import { expect, test } from "bun:test";
import { render } from "ink-testing-library";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SendTurnOptions, TurnResult } from "../src/chat/agent-session";
import type { ChatSession } from "../src/chat/repl";
import { TuiApp } from "../src/tui/app";
import { TurnGate, waitFor } from "./helpers/wait";

/**
 * F4 (#807): the live answer must be rendered by the same renderer as the committed
 * answer. Today the live path projects plain `answerLines` strings (no code box),
 * while the committed `<Static>` path renders `<Markdown>` (boxed code, styled heading).
 */
const ANSWER = "# Titulo\n\n**forte** e `code`\n\n```\nlinha()\n```\n";

class MarkdownStreamSession implements ChatSession {
  model = "p/m1";
  park: TurnGate | undefined;
  async send(
    prompt: string,
    signal?: AbortSignal,
    onToken?: (text: string) => void,
    _attachments?: Parameters<ChatSession["send"]>[3],
    turn?: SendTurnOptions,
  ): Promise<TurnResult> {
    void signal;
    void onToken;
    const at = new Date().toISOString();
    turn?.observer?.({ kind: "answer.delta", turnId: "t", text: ANSWER, at });
    if (this.park !== undefined) await this.park.enter();
    return {
      final: ANSWER, model: this.model, steps: 1, tokensIn: 10, tokensOut: 5, costUsd: 0.001,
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
 * The lines of the frame that carry the code-block body, borders included. Trailing
 * padding is stripped: the committed `<Static>` column stretches to its widest line
 * (#915 divider, #849 container border), so the box width is layout, not renderer.
 */
function codeLines(frame: string): string[] {
  return frame.split("\n").filter((line) => line.includes("linha()")).map((line) => line.replace(/ +│$/, "│"));
}

test("the streamed answer and the committed answer share one renderer (#807)", async () => {
  const session = new MarkdownStreamSession();
  const gate = new TurnGate();
  session.park = gate;
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-parity-"));
  const instance = render(<TuiApp session={session} cwd={cwd} branch="main" />);
  try {
    await waitFor(() => (instance.lastFrame() ?? "").includes("enter sends"), "composer ready");
    instance.stdin.write("oi");
    instance.stdin.write("\r");
    await waitFor(() => gate.parked === 1, "turn parked");
    await new Promise((resolve) => setTimeout(resolve, 250));
    const live = instance.lastFrame() ?? "";

    // While streaming, the code block is boxed exactly like the committed Markdown:
    // a `single` border (┌ … ┐ / └ … ┘), not a bare projected line.
    expect(live).toContain("┌");
    expect(live).toContain("└");
    // The heading and the inline code never show raw markdown marks on either path.
    expect(live).toContain("Titulo");
    expect(live).not.toContain("# Titulo");
    expect(live).not.toContain("```");

    gate.release();
    await waitFor(() => (instance.lastFrame() ?? "").includes("Titulo") && !(instance.lastFrame() ?? "").includes("▸ responding"), "turn committed");
    await new Promise((resolve) => setTimeout(resolve, 150));
    const committed = instance.lastFrame() ?? "";
    expect(committed).toContain("┌");
    // The code block is byte-identical between the last streamed frame and the committed one.
    expect(codeLines(live)).toEqual(codeLines(committed));
  } finally {
    instance.unmount();
  }
}, 30_000);
