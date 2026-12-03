import { expect, test } from "bun:test";
import { render } from "ink-testing-library";
import type { SendTurnOptions, TurnResult } from "../src/chat/agent-session";
import type { ChatSession } from "../src/chat/repl";
import type { TurnEvent } from "../src/chat/turn-events";
import { TuiApp } from "../src/tui/app";
import { createApprovalBridge } from "../src/tui/approvals";
import { displayWidth } from "../src/tui/timeline";
import { TurnGate, waitFor } from "./helpers/wait";

/** Pin the six TUIX states as real Ink frames at 120, 80 and 60 columns (#728). */
const WIDTHS = [120, 80, 60] as const;

function result(final: string): TurnResult {
  return {
    final, model: "p/m1", steps: 1, tokensIn: 10, tokensOut: 5, costUsd: 0.001,
    totalTokensIn: 10, totalTokensOut: 5, totalCostUsd: 0.001,
    contextTokens: 10, contextLimit: 100, contextRatio: 0.1, warning: false, trimmed: false, servedModels: [],
  };
}

type Mode = "thinking" | "streaming" | "error" | "done" | "approval";

/** A session that parks mid-turn so the in-flight states stay observable. */
class StateSession implements ChatSession {
  model = "p/m1";
  sent: string[] = [];
  park: TurnGate | undefined;
  constructor(private readonly mode: Mode) {}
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
    if (this.mode === "streaming") {
      onToken?.("The ledger grew because every tool call appends a record.");
      turn?.observer?.({ kind: "answer.delta", turnId: "t", text: "The ledger grew because every tool call appends a record.", at });
    }
    if (this.mode === "error") throw new Error("network timeout");
    if (this.park !== undefined) await this.park.enter();
    return result(`eco:${prompt}`);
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
    return [{ name: "p", kind: "openai-compat", credentialRef: "KEY" /* reference name only (I-03) */, quotaDomain: "p", models: ["m1"] }];
  }
  setProvider(name: string): string { return name; }
  close(): Promise<void> { return Promise.resolve(); }
  snapshot(): ReturnType<ChatSession["snapshot"]> {
    return { id: "s1", startedAt: new Date().toISOString(), model: "p/m1", messages: [], turns: 0, tokensIn: 10, tokensOut: 5, costUsd: 0.001 };
  }
}

/**
 * True when the frame carries a line that spans the whole terminal: the composer border is
 * drawn at exactly the measured width, so this is the readiness gate for every helper. A
 * frame captured before the `resize` lands (ink-testing-library defaults to 100 columns)
 * can never be pinned under a width label it does not have.
 */
function spansWidth(frame: string, width: number): boolean {
  return frame.split("\n").some((line) => displayWidth(line) === width);
}

/** Renders the empty state: no turn has started, so only the identity zone exists. */
async function emptyFrame(width: number): Promise<string> {
  // A fixed cwd: the frame prints it, and a random path would make the snapshot useless.
  const instance = render(<TuiApp session={new StateSession("done")} cwd="/tmp/astro" branch="main" />);
  Object.defineProperty(instance.stdout, "columns", { get: () => width, configurable: true });
  Object.defineProperty(instance.stdout, "rows", { get: () => 60, configurable: true });
  instance.stdout.emit("resize");
  try {
    await waitFor(() => spansWidth(instance.lastFrame() ?? "", width), "frame at the requested width");
    return instance.lastFrame() ?? "";
  } finally {
    instance.unmount();
  }
}

/** Renders a live state by parking the turn once it is in flight. */
async function liveFrame(width: number, mode: Mode, ready: string): Promise<string> {
  // A fixed cwd: the frame prints it, and a random path would make the snapshot useless.
  const session = new StateSession(mode);
  const park = new TurnGate();
  session.park = park;
  const instance = render(<TuiApp session={session} cwd="/tmp/astro" branch="main" />);
  Object.defineProperty(instance.stdout, "columns", { get: () => width, configurable: true });
  Object.defineProperty(instance.stdout, "rows", { get: () => 60, configurable: true });
  instance.stdout.emit("resize");
  try {
    instance.stdin.write("oi");
    instance.stdin.write("\r");
    await waitFor(() => (instance.lastFrame() ?? "").includes(ready), "live state on screen");
    await new Promise((resolve) => setTimeout(resolve, 120));
    return instance.lastFrame() ?? "";
  } finally {
    instance.unmount();
  }
}

/** Renders a completed turn: the answer is committed and the box is gone. */
async function doneFrame(width: number): Promise<string> {
  // A fixed cwd: the frame prints it, and a random path would make the snapshot useless.
  const instance = render(<TuiApp session={new StateSession("done")} cwd="/tmp/astro" branch="main" />);
  Object.defineProperty(instance.stdout, "columns", { get: () => width, configurable: true });
  Object.defineProperty(instance.stdout, "rows", { get: () => 60, configurable: true });
  instance.stdout.emit("resize");
  try {
    instance.stdin.write("oi");
    instance.stdin.write("\r");
    await waitFor(() => (instance.lastFrame() ?? "").includes("eco:oi"), "turn answered");
    await new Promise((resolve) => setTimeout(resolve, 80));
    return instance.lastFrame() ?? "";
  } finally {
    instance.unmount();
  }
}

/** Renders the error state: a failed turn writes the error line and its hint. */
async function errorFrame(width: number): Promise<string> {
  // A fixed cwd: the frame prints it, and a random path would make the snapshot useless.
  const instance = render(<TuiApp session={new StateSession("error")} cwd="/tmp/astro" branch="main" />);
  Object.defineProperty(instance.stdout, "columns", { get: () => width, configurable: true });
  Object.defineProperty(instance.stdout, "rows", { get: () => 60, configurable: true });
  instance.stdout.emit("resize");
  try {
    instance.stdin.write("oi");
    instance.stdin.write("\r");
    await waitFor(() => (instance.lastFrame() ?? "").includes("erro"), "error line on screen");
    await new Promise((resolve) => setTimeout(resolve, 80));
    return instance.lastFrame() ?? "";
  } finally {
    instance.unmount();
  }
}

test("empty frame at 120, 80 and 60 columns (#728)", async () => {
  const frames = [];
  for (const width of WIDTHS) frames.push(`### empty @${width}\n${await emptyFrame(width)}`);
  expect(frames.join("\n\n")).toMatchSnapshot("six states");
}, 30_000);

test("thinking frame at 120, 80 and 60 columns (#728)", async () => {
  const frames = [];
  for (const width of WIDTHS) frames.push(`### thinking @${width}\n${await liveFrame(width, "thinking", "thinking")}`);
  expect(frames.join("\n\n")).toMatchSnapshot("six states");
}, 60_000);

test("streaming frame at 120, 80 and 60 columns (#728)", async () => {
  const frames = [];
  for (const width of WIDTHS) frames.push(`### streaming @${width}\n${await liveFrame(width, "streaming", "The ledger grew")}`);
  expect(frames.join("\n\n")).toMatchSnapshot("six states");
}, 60_000);

test("done frame at 120, 80 and 60 columns (#728)", async () => {
  const frames = [];
  for (const width of WIDTHS) frames.push(`### done @${width}\n${await doneFrame(width)}`);
  expect(frames.join("\n\n")).toMatchSnapshot("six states");
}, 60_000);

test("error frame at 120, 80 and 60 columns (#728)", async () => {
  const frames = [];
  for (const width of WIDTHS) frames.push(`### error @${width}\n${await errorFrame(width)}`);
  expect(frames.join("\n\n")).toMatchSnapshot("six states");
}, 60_000);

/** Renders the approval state: the question owns the composer while the timeline runs. */
async function approvalFrame(width: number): Promise<string> {
  const bridge = createApprovalBridge();
  const session = new StateSession("approval");
  const park = new TurnGate();
  session.park = park;
  const send = session.send.bind(session);
  session.send = async (
    prompt: string,
    signal?: AbortSignal,
    onToken?: (text: string) => void,
    attachments?: Parameters<ChatSession["send"]>[3],
    turn?: SendTurnOptions,
  ): Promise<TurnResult> => {
    turn?.observer?.({ kind: "tool.start", turnId: "t", callId: "c1", name: "run_command", arguments: JSON.stringify({ command: "bun test" }), at: new Date().toISOString() });
    await bridge.approveTool({ name: "run_command", action: "shell", mode: "ask" });
    return send(prompt, signal, onToken, attachments, turn);
  };
  const instance = render(
    <TuiApp session={session} cwd="/tmp/astro" branch="main" approvals={bridge} />,
  );
  Object.defineProperty(instance.stdout, "columns", { get: () => width, configurable: true });
  Object.defineProperty(instance.stdout, "rows", { get: () => 60, configurable: true });
  instance.stdout.emit("resize");
  try {
    instance.stdin.write("run tests");
    instance.stdin.write("\r");
    await waitFor(() => (instance.lastFrame() ?? "").includes("bun test"), "approval on screen");
    await new Promise((resolve) => setTimeout(resolve, 120));
    return instance.lastFrame() ?? "";
  } finally {
    // Release the pending approval so the unmount does not leave a bridge waiting.
    void bridge.approveTool({ name: "run_command", action: "shell", mode: "ask" });
    instance.unmount();
  }
}

test("approval frame at 120, 80 and 60 columns (#728)", async () => {
  const frames = [];
  for (const width of WIDTHS) frames.push(`### approval @${width}\n${await approvalFrame(width)}`);
  expect(frames.join("\n\n")).toMatchSnapshot("six states");
}, 60_000);