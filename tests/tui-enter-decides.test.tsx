import { expect, test } from "bun:test";
import { render } from "ink-testing-library";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TurnResult } from "../src/chat/agent-session";
import type { ConfigSummary } from "../src/chat/config-summary";
import type { ChatSession } from "../src/chat/repl";
import { TuiApp } from "../src/tui/app";
import { TurnGate, waitFor } from "./helpers/wait";

/**
 * Records what the composer actually dispatched. Slash commands never reach `send`, so the
 * assertions that pin a *command* read the frame; the ones that pin a *prompt* read this list.
 */
class RecordingSession implements ChatSession {
  model = "p/m1";
  readonly sent: string[] = [];
  park: TurnGate | undefined;
  async send(prompt: string): Promise<TurnResult> {
    this.sent.push(prompt);
    if (this.park !== undefined) await this.park.enter();
    return {
      final: `eco:${prompt}`, model: "p/m1", steps: 1, tokensIn: 10, tokensOut: 5, costUsd: 0.001,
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
  configSummary(): ConfigSummary {
    return { configPath: "/tmp/astro.config.json", maxSteps: 12, permissionMode: "ask", approvalTimeoutMs: "300000 (default)", costs: [], budget: "no budget", knobs: [] };
  }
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

/** Only reachable when `/resume` actually ran, so it cannot be satisfied by the panel. */
const RESUME_RAN = "no persist";

async function open(session: RecordingSession): Promise<ReturnType<typeof render>> {
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-enter-"));
  const instance = render(<TuiApp session={session} cwd={cwd} branch="main" />);
  await waitFor(() => (instance.lastFrame() ?? "").includes("enter sends"), "composer ready");
  return instance;
}

test("Enter decides in one press: the highlighted completion is applied and run (#741)", async () => {
  const session = new RecordingSession();
  const instance = await open(session);
  try {
    instance.stdin.write("/re");
    await waitFor(() => (instance.lastFrame() ?? "").includes("/resume"), "panel shows the completion");
    instance.stdin.write("\r");
    // One press applied the completion and ran the command: the output only the command
    // produces is on screen, and no second Enter was needed.
    await waitFor(() => (instance.lastFrame() ?? "").includes(RESUME_RAN), "one press ran the command");
    expect(session.sent).toEqual([]); // a command does not become a prompt
  } finally {
    instance.unmount();
  }
}, 20_000);

test("Tab applies the highlighted suggestion without running it (#741)", async () => {
  const session = new RecordingSession();
  const instance = await open(session);
  try {
    instance.stdin.write("/re");
    await waitFor(() => (instance.lastFrame() ?? "").includes("/resume"), "panel shows the completion");
    instance.stdin.write("\t");
    // Tab rewrote the line and ran nothing: the panel still offers the list.
    await waitFor(() => (instance.lastFrame() ?? "").includes("/resume"), "line shows the applied completion");
    expect(instance.lastFrame()).not.toContain(RESUME_RAN);
    instance.stdin.write("\r");
    await waitFor(() => (instance.lastFrame() ?? "").includes(RESUME_RAN), "the next Enter ran it");
  } finally {
    instance.unmount();
  }
}, 20_000);

test("Enter with a suggestion open but the line carrying an argument runs the line (#741)", async () => {
  const session = new RecordingSession();
  const instance = await open(session);
  try {
    // A line with a space never takes the apply-completion branch, even while the panel
    // still offers completions for its prefix.
    instance.stdin.write("/model p/m1");
    instance.stdin.write("\r");
    // The line ran as typed: the composer is empty and no completion replaced it (a
    // completion would have left `/model` on the line).
    await waitFor(() => !(instance.lastFrame() ?? "").includes("/model p/m1"), "the line was submitted as typed");
    expect(instance.lastFrame()).not.toContain("❯ /model");
  } finally {
    instance.unmount();
  }
}, 20_000);

test("Enter with no suggestion runs the line as typed (#741)", async () => {
  const session = new RecordingSession();
  const instance = await open(session);
  try {
    instance.stdin.write("bom dia");
    instance.stdin.write("\r");
    await waitFor(() => session.sent.length === 1, "the prompt ran as typed");
    expect(session.sent).toEqual(["bom dia"]);
  } finally {
    instance.unmount();
  }
}, 20_000);

test("Enter during a turn queues the applied completion and drains after it (#741, #560)", async () => {
  const session = new RecordingSession();
  const park = new TurnGate();
  session.park = park;
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-enter-queue-"));
  const instance = render(<TuiApp session={session} cwd={cwd} branch="main" />);
  await waitFor(() => (instance.lastFrame() ?? "").includes("enter sends"), "composer ready");
  try {
    instance.stdin.write("primeiro");
    instance.stdin.write("\r");
    await waitFor(() => park.parked === 1, "first turn in flight");
    // While the turn runs, Enter decides the completion and queues the applied text.
    instance.stdin.write("/re");
    await waitFor(() => (instance.lastFrame() ?? "").includes("/resume"), "panel shows the completion");
    instance.stdin.write("\r");
    await waitFor(() => (instance.lastFrame() ?? "").includes("queue: 1"), "the applied completion is queued");
    expect(instance.lastFrame()).not.toContain(RESUME_RAN); // queued, not run yet
    park.release();
    await waitFor(() => (instance.lastFrame() ?? "").includes(RESUME_RAN), "the queue drained and ran");
  } finally {
    instance.unmount();
  }
}, 30_000);

test("typing the exact command name runs it instead of the first autocomplete match (#969)", async () => {
  const session = new RecordingSession();
  const instance = await open(session);
  try {
    instance.stdin.write("/mode");
    // /mode is a prefix of /model: the panel lists both, /model highlighted first.
    await waitFor(() => (instance.lastFrame() ?? "").includes("/model"), "panel lists the prefix matches");
    instance.stdin.write("\r");
    // One press ran /mode: with #1003 bare /mode opens the mode picker on the config
    // screen. Had the first match been applied instead, the model picker ("search:")
    // would be on screen.
    await waitFor(() => (instance.lastFrame() ?? "").includes("permissions.mode:"), "the /mode picker ran");
    expect(instance.lastFrame()).not.toContain("search:");
    expect(session.sent).toEqual([]); // a command does not become a prompt
  } finally {
    instance.unmount();
  }
}, 20_000);