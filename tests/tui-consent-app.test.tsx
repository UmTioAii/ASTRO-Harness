import { expect, test } from "bun:test";
import { render } from "ink-testing-library";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatSession } from "../src/chat/repl";
import type { ModelInfo, SessionSnapshot, TurnResult } from "../src/chat/agent-session";
import { TuiApp } from "../src/tui/app";
import { createConsentBridge } from "../src/tui/consent-bridge";
import { waitFor } from "./helpers/wait";

class FakeSession implements ChatSession {
  model = "p/m1";
  compact(): Promise<string> { return Promise.resolve("nao usado"); }
  async send(prompt: string): Promise<TurnResult> {
    return {
      final: `eco:${prompt}`, model: this.model, steps: 1, tokensIn: 10, tokensOut: 5, costUsd: 0.001,
      totalTokensIn: 10, totalTokensOut: 5, totalCostUsd: 0.001, contextTokens: 10, contextLimit: 100,
      contextRatio: 0.1, warning: false, trimmed: false, servedModels: [],
    };
  }
  clear(): Promise<void> { return Promise.resolve(); }
  setModel(ref: string): string { this.model = ref; return ref; }
  listModels(): string[] { return ["p/m1"]; }
  listModelInfo(): ModelInfo[] { return [{ ref: "p/m1", provider: "p", id: "m1", tags: [], context: 8192, status: "active" }]; }
  listProviders() { return [{ name: "p", kind: "openai-compat", credentialRef: "KEY", quotaDomain: "default", models: ["m1"] }]; }
  setProvider(name: string): string { return `${name}/m1`; }
  providerName(): string { return this.model.split("/")[0]!; }
  health() { return Promise.resolve({ status: "ok" as const, checks: [] }); }
  resume(): Promise<void> { return Promise.resolve(); }
  snapshot(): SessionSnapshot {
    return { id: "s1", startedAt: "2026-11-01T00:00:00.000Z", model: this.model, messages: [], turns: 0, tokensIn: 0, tokensOut: 0, costUsd: 0.001 };
  }
  close(): Promise<void> { return Promise.resolve(); }
}

function composerLine(frame: string): string | undefined {
  return frame.split("\n").find((line) => line.includes("❯"));
}

test("the trust overlay owns the keyboard and the composer stays empty (F9, #875)", async () => {
  const session = new FakeSession();
  const bridge = createConsentBridge();
  const instance = render(<TuiApp session={session} cwd={mkdtempSync(join(tmpdir(), "astro-consent-app-"))} consentBridge={bridge} />);
  try {
    const pending = bridge.ask("/tmp/astro-trust");
    await waitFor(() => (instance.lastFrame() ?? "").includes("is not trusted yet"), "trust overlay");
    await new Promise((resolve) => setTimeout(resolve, 200));
    instance.stdin.write("y");
    expect(await pending).toBe(true);
    await waitFor(() => !(instance.lastFrame() ?? "").includes("is not trusted yet"), "trust overlay closed");
    const composer = composerLine(instance.lastFrame() ?? "");
    expect(composer, "composer row").toBeDefined();
    expect(composer).not.toMatch(/❯\s*y/);
  } finally {
    instance.unmount();
  }
});

test("/terms owns the keyboard and the composer stays empty (F9, #875)", async () => {
  const session = new FakeSession();
  const instance = render(<TuiApp session={session} cwd={mkdtempSync(join(tmpdir(), "astro-terms-app-"))} />);
  try {
    await waitFor(() => (instance.lastFrame() ?? "").includes("astro · /help"), "composer ready");
    await new Promise((resolve) => setTimeout(resolve, 100));
    instance.stdin.write("/terms");
    instance.stdin.write("\r");
    await waitFor(() => (instance.lastFrame() ?? "").includes("Terms of use"), "terms screen");
    await new Promise((resolve) => setTimeout(resolve, 200));
    instance.stdin.write("x");
    await waitFor(() => !(instance.lastFrame() ?? "").includes("Terms of use"), "terms screen closed");
    const composer = composerLine(instance.lastFrame() ?? "");
    expect(composer, "composer row").toBeDefined();
    expect(composer).not.toMatch(/❯\s*x/);
  } finally {
    instance.unmount();
  }
});

