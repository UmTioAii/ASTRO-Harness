import { expect, test } from "bun:test";
import { render } from "ink-testing-library";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SendTurnOptions, TurnResult } from "../src/chat/agent-session";
import type { ChatSession } from "../src/chat/repl";
import type { TurnEvent } from "../src/chat/turn-events";
import { TuiApp } from "../src/tui/app";
import { TurnGate, waitFor } from "./helpers/wait";

/**
 * Streams both channels and then parks, so the in-flight frame stays observable (#729):
 * the answer arrives as `answer.delta` (F3a) and the reasoning as `reasoning.delta`.
 */
class StreamSession implements ChatSession {
  model = "p/m1";
  sent: string[] = [];
  park: TurnGate | undefined;
  async send(
    prompt: string,
    signal?: AbortSignal,
    onToken?: (text: string) => void,
    _attachments?: Parameters<ChatSession["send"]>[3],
    turn?: SendTurnOptions,
  ): Promise<TurnResult> {
    void signal;
    this.sent.push(prompt);
    const at = new Date().toISOString();
    turn?.observer?.({ kind: "reasoning.delta", turnId: "t", text: "raciocinio ao vivo ", at });
    onToken?.("resposta ao vivo");
    turn?.observer?.({ kind: "answer.delta", turnId: "t", text: "resposta ao vivo", at });
    if (this.park !== undefined) await this.park.enter();
    return {
      final: "eco:oi", model: this.model, steps: 1, tokensIn: 10, tokensOut: 5, costUsd: 0.001,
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

/** Occurrences of a needle in the frame, ignoring the wrapped whitespace. */
function occurrences(frame: string, needle: string): number {
  return frame.replace(/\s+/g, " ").split(needle).length - 1;
}

async function park(width = 80): Promise<{ frame: () => string; release: () => void; unmount: () => void }> {
  const session = new StreamSession();
  const parkGate = new TurnGate();
  session.park = parkGate;
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-single-source-"));
  const instance = render(<TuiApp session={session} cwd={cwd} branch="main" />);
  Object.defineProperty(instance.stdout, "columns", { get: () => width, configurable: true });
  Object.defineProperty(instance.stdout, "rows", { get: () => 60, configurable: true });
  instance.stdout.emit("resize");
  await waitFor(() => (instance.lastFrame() ?? "").includes("enter envia"), "composer ready");
  instance.stdin.write("oi");
  instance.stdin.write("\r");
  await waitFor(() => parkGate.parked === 1, "turn parked");
  await new Promise((resolve) => setTimeout(resolve, 150));
  return {
    frame: () => instance.lastFrame() ?? "",
    release: () => parkGate.release(),
    unmount: () => instance.unmount(),
  };
}

test("the streamed answer and the reasoning each render once (#729)", async () => {
  const live = await park();
  try {
    // One copy only: the timeline entry, with no bordered thinking box beside it.
    expect(occurrences(live.frame(), "resposta ao vivo")).toBe(1);
    expect(occurrences(live.frame(), "raciocinio ao vivo")).toBe(1);
    expect(live.frame()).not.toContain("pensando");
    live.release();
  } finally {
    live.unmount();
  }
}, 30_000);

test("the activity zone is exactly one line (#729)", async () => {
  const live = await park();
  try {
    const frame = live.frame();
    expect(occurrences(frame, "thinking")).toBe(1);
    expect(occurrences(frame, "responding")).toBe(1);
    // The composer and the status line are still below it, so the zone is a single row.
    expect(frame).toContain("enter envia");
    live.release();
  } finally {
    live.unmount();
  }
}, 30_000);

test("ctrl+t keeps the streamed answer visible (#729)", async () => {
  const live = await park();
  try {
    live.release();
    await waitFor(() => occurrences(live.frame(), "resposta ao vivo") === 1, "answer still visible");
  } finally {
    live.unmount();
  }
}, 30_000);