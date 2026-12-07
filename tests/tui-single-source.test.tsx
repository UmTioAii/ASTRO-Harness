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
      contextTokens: 10, contextLimit: 100, contextRatio: 0.1, warning: false, trimmed: false, servedModels: [],
    };
  }
  compact(): Promise<string> { return Promise.resolve("unused"); }
  clear(): Promise<void> {
    return Promise.resolve();
  }
  resume(): Promise<void> {
    return Promise.resolve();
  }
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
 * A StreamSession that emits no event: the turn has produced nothing yet, so zone 2
 * reads `thinking` and the clock is the only thing that can price the phase (#729).
 */
class QuietSession extends StreamSession {
  async send(
    prompt: string,
    signal?: AbortSignal,
    onToken?: (text: string) => void,
    attachments?: Parameters<StreamSession["send"]>[3],
    turn?: SendTurnOptions,
  ): Promise<TurnResult> {
    void onToken;
    void attachments;
    void turn;
    if (this.park !== undefined) await this.park.enter();
    return {
      final: `eco:${prompt}`, model: this.model, steps: 1, tokensIn: 10, tokensOut: 5, costUsd: 0.001,
      totalTokensIn: 10, totalTokensOut: 5, totalCostUsd: 0.001,
      contextTokens: 10, contextLimit: 100, contextRatio: 0.1, warning: false, trimmed: false, servedModels: [],
    };
  }
}

/** Occurrences of a needle in the frame, ignoring the wrapped whitespace. */
function occurrences(frame: string, needle: string): number {
  return frame.replace(/\s+/g, " ").split(needle).length - 1;
}

/** Parks a turn that produced nothing yet, so the activity line stays `thinking`. */
async function parkQuiet(): Promise<{ frame: () => string; release: () => void; unmount: () => void }> {
  const session = new QuietSession();
  const parkGate = new TurnGate();
  session.park = parkGate;
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-quiet-"));
  const instance = render(<TuiApp session={session} cwd={cwd} branch="main" />);
  await waitFor(() => (instance.lastFrame() ?? "").includes("enter envia"), "composer ready");
  instance.stdin.write("oi");
  instance.stdin.write("\r");
  await waitFor(() => parkGate.parked === 1, "turn parked");
  await new Promise((resolve) => setTimeout(resolve, 120));
  return {
    frame: () => instance.lastFrame() ?? "",
    release: () => parkGate.release(),
    unmount: () => instance.unmount(),
  };
}

async function park(
  width = 80,
): Promise<{ frame: () => string; release: () => void; press: (key: string) => void; unmount: () => void }> {
  const session = new StreamSession();
  const parkGate = new TurnGate();
  session.park = parkGate;
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-single-source-"));
  const instance = render(<TuiApp session={session} cwd={cwd} branch="main" />);
  await waitFor(() => (instance.lastFrame() ?? "").includes("enter envia"), "composer ready");
  instance.stdin.write("oi");
  instance.stdin.write("\r");
  await waitFor(() => parkGate.parked === 1, "turn parked");
  // The sink coalesces the redraw, so the frame settles a tick after the turn parks.
  await new Promise((resolve) => setTimeout(resolve, 250));
  return {
    frame: () => instance.lastFrame() ?? "",
    release: () => parkGate.release(),
    press: (key: string) => instance.stdin.write(key),
    unmount: () => instance.unmount(),
  };
}

test("the streamed answer and the reasoning each render once (#729)", async () => {
  const live = await park();
  try {
    // One copy only: the timeline entry, with no bordered thinking box beside it.
    expect(occurrences(live.frame(), "resposta ao vivo")).toBe(1);
    // The reasoning is collapsed by default, so it is one header line, never a body copy.
    expect(occurrences(live.frame(), "▸ reasoning")).toBe(1);
    expect(live.frame()).not.toContain("raciocinio ao vivo");
    expect(live.frame()).not.toContain("pensando");
    live.release();
  } finally {
    live.unmount();
  }
}, 30_000);

test("the thinking line prices the elapsed seconds and stays one row (#729)", async () => {
  const live = await parkQuiet();
  try {
    // Before the first tick the line carries no duration; the tick then prices the phase.
    expect(occurrences(live.frame(), "\u25b8 thinking")).toBe(1);
    await waitFor(() => /\u25b8 thinking \u00b7 1s/.test(live.frame()), "second priced on the activity line", 5000);
    // Still exactly one row: the price never turns the zone into two lines.
    const zone = (live.frame()).split("\n").filter((line) => line.includes("\u25b8 thinking"));
    expect(zone).toHaveLength(1);
    live.release();
  } finally {
    live.unmount();
  }
}, 30_000);

test("the activity zone is exactly one line (#729)", async () => {
  const live = await park();
  try {
    const frame = live.frame();
    expect(occurrences(frame, "▸ responding")).toBe(1);
    // The composer and the status line are still below it, so the zone is a single row.
    expect(frame).toContain("enter entra na fila");
    live.release();
  } finally {
    live.unmount();
  }
}, 30_000);

test("the elapsed price resets on the next turn, on the same session (#729)", async () => {
  // One app instance, two turns: a per-render counter would carry the first turn's
  // seconds into the second turn's first frame.
  const session = new QuietSession();
  const gate = new TurnGate();
  session.park = gate;
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-two-turns-"));
  const instance = render(<TuiApp session={session} cwd={cwd} branch="main" />);
  await waitFor(() => (instance.lastFrame() ?? "").includes("enter envia"), "composer ready");
  const frame = (): string => instance.lastFrame() ?? "";
  try {
    instance.stdin.write("um");
    instance.stdin.write("\r");
    await waitFor(() => gate.parked === 1, "first turn parked");
    await waitFor(() => /\u25b8 thinking \u00b7 1s/.test(frame()), "first turn priced", 5000);
    gate.release();
    await waitFor(() => frame().includes("eco:um"), "first turn answered");

    instance.stdin.write("dois");
    instance.stdin.write("\r");
    await waitFor(() => gate.parked === 1, "second turn parked");
    // The second turn's first frame prices nothing, and never inherits "\u00b7 1s" or more.
    expect(frame()).not.toMatch(/\u25b8 thinking \u00b7 [1-9]\d*s/);
    await waitFor(() => /\u25b8 thinking \u00b7 1s/.test(frame()), "second turn priced from zero", 5000);
  } finally {
    instance.unmount();
  }
}, 30_000);
test("ctrl+t keeps the streamed answer visible (#729)", async () => {
  const live = await park();
  try {
    // ctrl+t collapses the reasoning body and must not cost the answer its only render.
    live.press("\u0014");
    await waitFor(
      () => occurrences(live.frame(), "resposta ao vivo") === 1 && live.frame().includes("\u25b8 reasoning"),
      "answer still visible after ctrl+t",
    );
    // Still exactly one copy: the store is the only place the answer lives.
    expect(occurrences(live.frame(), "resposta ao vivo")).toBe(1);
    // The reasoning is expanded now, and it is still the same collapsed-style entry.
    expect(live.frame()).toContain("raciocinio ao vivo");
    live.release();
    // After the turn commits, the live entry is dropped and the final answer replaces it.
    await waitFor(() => live.frame().includes("eco:oi"), "turn answered");
    expect(occurrences(live.frame(), "resposta ao vivo")).toBe(0);
    expect(occurrences(live.frame(), "eco:oi")).toBe(1);
  } finally {
    live.unmount();
  }
}, 30_000);