/**
 * #1036: a committed turn must not retain whole tool bodies for the session.
 * The history entry keeps the event tree (callIds, names, status — the transcript
 * still renders) and a bounded preview per body, so expanding a committed tool
 * still shows output without keeping the payload alive: measured retention before
 * the fix was ~4 MB of bodies per 25 turns (issue #1036).
 */
import { expect, test } from "bun:test";
import { render } from "ink-testing-library";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatMessage } from "../src/providers/types";
import type { ChatSession } from "../src/chat/repl";
import { TuiApp, WELCOME } from "../src/tui/app";
import { BODY_PREVIEW_CHARS } from "../src/tui/timeline-store";
import { renderTimeline } from "../src/tui/timeline";
import type { Entry } from "../src/tui/commands";
import { waitFor } from "./helpers/wait";

const status = { model: "p/m1", mode: "ask" as const, costUsd: 0.0021 };

const at = "2026-12-15T12:00:00.000Z";
const BODY = "x".repeat(4096);

class ToolBodySession implements ChatSession {
  model = "p/m1";
  #emitted = false;
  constructor(readonly body: string = BODY) {}
  #toolMessages: ChatMessage[] = [];

  async send(
    prompt: string,
    signal?: AbortSignal,
    _onToken?: (text: string) => void,
    _attachments?: unknown,
    turn?: { observer?: (event: unknown) => void },
  ): Promise<ReturnType<ChatSession["send"]> extends Promise<infer R> ? R : never> {
    void signal;
    const now = new Date().toISOString();
    turn?.observer?.({ kind: "tool.start", turnId: "t", callId: "c1", name: "run_command", arguments: '{"command":"ls"}', at: now });
    turn?.observer?.({ kind: "tool.end", turnId: "t", callId: "c1", isError: false, durationMs: 1, resultKey: "c1", at: now });
    this.#toolMessages = [{ role: "tool", toolCallId: "c1", content: this.body }];
    this.#emitted = true;
    return {
      final: `eco:${prompt}`, model: this.model, steps: 1, tokensIn: 10, tokensOut: 5, costUsd: 0.001,
      totalTokensIn: 10, totalTokensOut: 5, totalCostUsd: 0.001,
      contextTokens: 10, contextLimit: 100, contextRatio: 0.1, warning: false, trimmed: false, servedModels: [],
    };
  }
  compact(): Promise<string> { return Promise.resolve("unused"); }
  clear(): Promise<void> { return Promise.resolve(); }
  resume(): Promise<void> { return Promise.resolve(); }
  setModel(ref: string): string { this.model = ref; return ref; }
  listModels(): string[] { return ["p/m1"]; }
  providerName(): string { return "p"; }
  listProviders(): { name: string; kind: string; credentialRef?: string; quotaDomain: string; models: string[] }[] {
    return [{ name: "p", kind: "openai-compat", credentialRef: "KEY", quotaDomain: "p", models: ["m1"] }];
  }
  setProvider(name: string): string { this.model = `${name}/m1`; return this.model; }
  close(): Promise<void> { return Promise.resolve(); }
  permissionMode(): "ask" { return "ask"; }
  snapshot() {
    return {
      id: "s1", startedAt: at, model: "p/m1",
      messages: this.#emitted ? this.#toolMessages : [], turns: this.#emitted ? 1 : 0,
      tokensIn: 10, tokensOut: 5, costUsd: 0.001,
    };
  }
}

test("the committed timeline entry drops tool bodies — they only serve the live window (#1036)", async () => {
  const committed: Entry[] = [];
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-commit-retention-"));
  const instance = render(
    <TuiApp
      session={new ToolBodySession() as unknown as ChatSession}
      cwd={cwd}
      streamThrottleMs={0}
      onTimelineEntry={(entry) => committed.push(entry)}
    />,
  );
  try {
    await waitFor(() => (instance.lastFrame() ?? "").includes(WELCOME), "welcome committed");
    instance.stdin.write("liste");
    instance.stdin.write("\r");
    await waitFor(() => committed.length === 1, "turn committed");

    // The event tree survives: the transcript still shows the tool line.
    expect(committed[0]!.timeline?.entries.some((item) => item.kind === "tool" && item.callId === "c1")).toBe(true);
    // The payload is bounded: history keeps a preview, never the whole body.
    const retained = committed[0]!.results?.["c1"] ?? "";
    expect(retained.length).toBeLessThanOrEqual(BODY_PREVIEW_CHARS);
    expect(retained).toBe(BODY.slice(0, BODY_PREVIEW_CHARS));
  } finally {
    instance.unmount();
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30_000);

test("the committed preview still redacts at render (#1036, I-03)", async () => {
  const secret = "sk-abcdefghijklmnop123456";
  const committed: Entry[] = [];
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-commit-preview-"));
  const instance = render(
    <TuiApp
      session={new ToolBodySession(`token=${secret}`)}
      cwd={cwd}
      streamThrottleMs={0}
      onTimelineEntry={(entry) => committed.push(entry)}
    />,
  );
  try {
    await waitFor(() => (instance.lastFrame() ?? "").includes(WELCOME), "welcome committed");
    instance.stdin.write("liste");
    instance.stdin.write("\r");
    await waitFor(() => committed.length === 1, "turn committed");

    // The preview carries the (already ingest-redacted) prefix; the render path
    // applies the same whole-block redactor as the transcript, and a secret
    // never reaches the committed expanded line.
    const view = {
      state: { kind: "done" as const },
      status,
      expanded: { tools: true },
      results: committed[0]!.results ?? {},
      turn: committed[0]!.timeline,
    };
    const rendered = renderTimeline(view, 120).join("\n");
    expect(rendered).not.toContain(secret);
    expect(rendered).toContain("[REDACTED]");
  } finally {
    instance.unmount();
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30_000);
