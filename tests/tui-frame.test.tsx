/**
 * Frame snapshots pin the six TUIX states (#595 spec §6) at 120, 80 and 60 columns (#728),
 * plus a property test asserting no rendered line exceeds the terminal width across
 * 40-200 columns (dense below 80, where wrapping bites). The fixture carries only a
 * credential reference name, never a value (I-03).
 */
import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { render as inkRender } from "ink";
import { render } from "ink-testing-library";
import type { ReactElement } from "react";
import { TuiApp } from "../src/tui/app";
import { createApprovalBridge } from "../src/tui/approvals";
import type { ChatSession } from "../src/chat/repl";
import type { SessionSnapshot, TurnResult } from "../src/chat/agent-session";
import { TurnGate, waitFor } from "./helpers/wait";

const STATES = ["empty", "thinking", "streaming", "approval", "error", "done"] as const;
type FrameState = (typeof STATES)[number];
const WIDTHS = [120, 80, 60] as const;
/** Widths swept by the property test: every column 40-80, then every 5th up to 200. */
const SWEEP: number[] = [
  ...Array.from({ length: 41 }, (_, i) => 40 + i),
  ...Array.from({ length: 24 }, (_, i) => 85 + i * 5),
];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Strip ANSI escapes so line length is measured in display columns, not bytes. */
const stripAnsi = (s: string): string => s.replace(/\u001B\[[0-9;]*[A-Za-z]/g, "").replace(/\u001B\][^\u0007]*\u0007/g, "");

function result(final: string): TurnResult {
  return {
    final, model: "p/m1", steps: 1, tokensIn: 10, tokensOut: 5, costUsd: 0.001,
    totalTokensIn: 10, totalTokensOut: 5, totalCostUsd: 0.001,
    contextTokens: 10, contextLimit: 100, contextRatio: 0.1, warning: false, trimmed: false,
  };
}

class FakeSession implements ChatSession {
  model = "p/m1";
  sent: string[] = [];
  failNext = false;
  streamFirst = false;
  /** Parks the turn until released, so in-flight frames stay observable (#628). */
  gate: TurnGate | undefined;
  compact(): Promise<string> {
    return Promise.resolve("unused");
  }
  async send(prompt: string, signal?: AbortSignal, onToken?: (text: string) => void): Promise<TurnResult> {
    this.sent.push(prompt);
    if (this.gate !== undefined) {
      if (this.streamFirst) onToken?.("resposta parcial do modelo");
      await this.gate.enter();
    }
    if (this.failNext) {
      this.failNext = false;
      throw new Error("boom");
    }
    void signal;
    return result(`eco:${prompt}`);
  }
  clear(): void {}
  resume(_snapshot: SessionSnapshot): void {}
  setModel(ref: string): string {
    this.model = ref;
    return ref;
  }
  listModels(): string[] {
    return ["p/m1"];
  }
  listModelInfo() {
    return [{ ref: "p/m1", provider: "p", id: "m1", tags: [], context: 8192, status: "active" as const }];
  }
  listProviders() {
    return [{ name: "p", kind: "openai-compat" as const, credentialRef: "KEY", quotaDomain: "default", models: ["m1"] }];
  }
  setProvider(name: string): string {
    return `${name}/m1`;
  }
  health() {
    return Promise.resolve({ status: "ok" as const, checks: [] });
  }
  providerName(): string {
    return this.model.split("/")[0]!;
  }
  snapshot(): SessionSnapshot {
    return {
      id: "s1", startedAt: "2026-11-24T12:00:00.000Z", model: this.model, messages: [], turns: this.sent.length,
      tokensIn: 10, tokensOut: 5, costUsd: 0.001,
    };
  }
  close(): void {}
}

/** Minimal harness surface both renderers expose. */
interface Harness {
  stdin: { write(data: string): void };
  lastFrame(): string;
  unmount(): void;
}

/** ink-testing-library instance + post-render resize (repo convention for snapshots). */
function renderResized(element: ReactElement, width: number): Harness {
  const instance = render(element);
  Object.defineProperty(instance.stdout, "columns", { get: () => width, configurable: true });
  instance.stdout.emit("resize");
  return {
    stdin: instance.stdin,
    lastFrame: () => instance.lastFrame() ?? "",
    unmount: () => instance.unmount(),
  };
}

/** Minimal stdout/stdin doubles for a fresh-width render (mirrors ink-testing-library). */
class TestStdout extends EventEmitter {
  constructor(readonly columns: number, readonly rows = 50, readonly frames: string[] = []) {
    super();
  }
  write(frame: string): void {
    this.frames.push(frame);
  }
}

class TestStdin extends EventEmitter {
  isTTY = true;
  data: string | null = null;
  setEncoding(): void {}
  setRawMode(): void {}
  resume(): void {}
  pause(): void {}
  ref(): void {}
  unref(): void {}
  write(data: string): void {
    this.data = data;
    this.emit("readable");
    this.emit("data", data);
  }
  read(): string | null {
    const d = this.data;
    this.data = null;
    return d;
  }
}

/**
 * Fresh render at an exact width: a custom stdout with `columns` set before Ink's first
 * frame, so `<Static>` scrollback wraps at the real width instead of staying stale from
 * the 100-column default (Ink never re-renders Static on resize).
 */
function renderFresh(element: ReactElement, width: number): Harness {
  const stdout = new TestStdout(width);
  const stdin = new TestStdin();
  const instance = inkRender(element, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    debug: true,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  return {
    stdin,
    lastFrame: () => stdout.frames[stdout.frames.length - 1] ?? "",
    unmount: () => instance.unmount(),
  };
}

function appElement(session: FakeSession, bridge: ReturnType<typeof createApprovalBridge>): ReactElement {
  return <TuiApp session={session as ChatSession} cwd="/tmp/astro" branch="main" approvals={bridge} />;
}

/** Drive a freshly rendered harness into `state`; the caller snapshots/measures and unmounts. */
async function drive(h: Harness, state: FrameState, session: FakeSession, bridge: ReturnType<typeof createApprovalBridge>): Promise<void> {
  // Markers match on the ANSI-stripped, whitespace-normalized frame: narrow widths wrap
  // lines and the selection highlight splits the marker with escape codes (#728).
  const frameHas = (text: string): boolean => stripAnsi(h.lastFrame()).replace(/\s+/g, " ").includes(text);
  switch (state) {
    case "empty":
      await waitFor(() => frameHas("/help"), "empty frame");
      break;
    case "thinking":
      h.stdin.write("oi");
      h.stdin.write("\r");
      await waitFor(() => session.gate!.parked === 1 && frameHas("pensando"), "thinking frame");
      break;
    case "streaming":
      h.stdin.write("oi");
      h.stdin.write("\r");
      await waitFor(() => session.gate!.parked === 1 && frameHas("resposta parcial"), "streaming frame");
      break;
    case "approval":
      void bridge.approveTool({
        name: "edit", action: "edit", mode: "ask",
        diff: { path: "src/a.ts", content: "@@ -1 +1 @@\n-old\n+new\n" },
      });
      // Short marker: inside the bordered panel, narrow widths wrap "tab ver diff" across
      // lines with border glyphs between the words.
      await waitFor(() => frameHas("deny:"), "approval frame");
      break;
    case "error":
      h.stdin.write("oi");
      h.stdin.write("\r");
      await waitFor(() => frameHas("erro: boom"), "error frame");
      break;
    case "done":
      h.stdin.write("oi");
      h.stdin.write("\r");
      await waitFor(() => frameHas("eco:oi"), "done frame");
      break;
  }
  await sleep(100);
}

function fixture(state: FrameState): { session: FakeSession; bridge: ReturnType<typeof createApprovalBridge> } {
  const session = new FakeSession();
  const bridge = createApprovalBridge();
  if (state === "thinking" || state === "streaming") session.gate = new TurnGate();
  if (state === "streaming") session.streamFirst = true;
  if (state === "error") session.failNext = true;
  return { session, bridge };
}

async function renderAt(state: FrameState, width: number, fresh: boolean): Promise<{ h: Harness; session: FakeSession }> {
  const { session, bridge } = fixture(state);
  const h = fresh ? renderFresh(appElement(session, bridge), width) : renderResized(appElement(session, bridge), width);
  try {
    await drive(h, state, session, bridge);
  } catch (e) {
    h.unmount();
    throw e;
  }
  return { h, session };
}

/** Release a parked turn before unmount so no gate promise or timer outlives the instance. */
async function releaseAndUnmount(h: Harness, session: FakeSession): Promise<void> {
  if (session.gate !== undefined && session.gate.parked > 0) {
    session.gate.release();
    await sleep(50);
  }
  h.unmount();
}

for (const state of STATES) {
  for (const width of WIDTHS) {
    test(`frame ${state} at ${width} columns is pinned (#728)`, async () => {
      const { h, session } = await renderAt(state, width, false);
      try {
        expect(h.lastFrame()).toMatchSnapshot();
      } finally {
        await releaseAndUnmount(h, session);
      }
    });
  }
}

test(
  "no rendered line exceeds the terminal width for the six states, swept 40-200 (#728)",
  async () => {
    for (const state of STATES) {
      for (const width of SWEEP) {
        const { h, session } = await renderAt(state, width, true);
        try {
          for (const line of h.lastFrame().split("\n")) {
            const len = stripAnsi(line).length;
            if (len > width) {
              throw new Error(
                `state ${state} at ${width} columns: line is ${len} columns wide: ${JSON.stringify(stripAnsi(line))}`,
              );
            }
          }
        } finally {
          await releaseAndUnmount(h, session);
        }
      }
    }
  },
  600_000,
);
