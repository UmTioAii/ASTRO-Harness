/**
 * #907 (spec S-1): the committed transcript lives in one `<Static>` that must stay
 * mounted for the whole session. `TuiApp` used to return `screenView` before the
 * frame, unmounting `AppFrame`; because `<Static>` counts printed items rather than
 * identities, the remount reprinted the whole scrollback — welcome line, previous
 * turns and the bypass banner.
 *
 * The marker is counted per captured frame instead of over the concatenation of the
 * frames: `ink-testing-library` renders through Ink's debug path, which writes the
 * accumulated `<Static>` output at the head of every frame, so concatenating frames
 * repeats the transcript even when nothing was reprinted. Per frame the count can
 * only show presence (≥1) or absence (0): a remount resets Ink's static accumulator,
 * so a reprint is indistinguishable from a first print here. Remount detection lives
 * in `tests/tui-static-render-count.test.tsx` (#920): a render-callback seam counts
 * renders per entry id, and a `key`-forced remount grows the counts.
 */
import { expect, test } from "bun:test";
import { render } from "ink-testing-library";
import { makeTmpDir } from "./tmp";
import { join } from "node:path";
import { TuiApp, WELCOME } from "../src/tui/app";
import { SessionApi } from "../src/chat/session-api";
import type { ConfigSummary } from "../src/chat/config-summary";
import type { ModelInfo, TurnResult } from "../src/chat/agent-session";
import type { ChatSession } from "../src/chat/repl";
import { validateConfig } from "../src/core/config";
import type { PermissionMode } from "../src/permissions";
import { ProfileManager } from "../src/providers/profile-manager";
import { createApprovalBridge, type ApprovalBridge } from "../src/tui/approvals";
import { waitFor } from "./helpers/wait";

/** The answer of the committed turn: a second `<Static>` entry, printed once with the welcome line. */
const ANSWER = "eco:oi";

class FakeSession implements ChatSession {
  model = "p/m1";

  async send(prompt: string): Promise<TurnResult> {
    return {
      final: `eco:${prompt}`, model: this.model, steps: 1, tokensIn: 10, tokensOut: 5, costUsd: 0.001,
      totalTokensIn: 10, totalTokensOut: 5, totalCostUsd: 0.001, contextTokens: 10, contextLimit: 100,
      contextRatio: 0.1, warning: false, trimmed: false, servedModels: [],
    };
  }
  compact(): Promise<string> { return Promise.resolve("unused"); }
  clear(): Promise<void> { return Promise.resolve(); }
  resume(): Promise<void> { return Promise.resolve(); }
  setModel(ref: string): string { this.model = ref; return ref; }
  listModels(): string[] { return ["p/m1"]; }
  listModelInfo(): ModelInfo[] {
    return [{ ref: "p/m1", provider: "p", id: "m1", tags: [], context: 8192, status: "active" }];
  }
  listProviders() {
    return [{ name: "p", kind: "openai-compat", credentialRef: "KEY", quotaDomain: "default", models: ["m1"] }];
  }
  setProvider(name: string): string { return `${name}/m1`; }
  providerName(): string { return "p"; }
  permissionMode(): PermissionMode { return "ask"; }
  configSummary(): ConfigSummary {
    return {
      configPath: "/tmp/astro.config.json", maxSteps: 12, permissionMode: "ask",
      approvalTimeoutMs: "300000 (default)", costs: [], budget: "no budget",
      knobs: [{ key: "run.maxRoundsPerTurn", value: "12" }, { key: "permissions.mode", value: "ask" }],
    };
  }
  snapshot(): ReturnType<ChatSession["snapshot"]> {
    return {
      id: "s1", startedAt: "2026-12-10T12:00:00.000Z", model: this.model, messages: [], turns: 0,
      tokensIn: 10, tokensOut: 5, costUsd: 0.001,
    };
  }
  close(): Promise<void> { return Promise.resolve(); }
}

function profileManager(): ProfileManager {
  const home = makeTmpDir("astro-tui-reprint-home-");
  return new ProfileManager({
    project: validateConfig({
      providers: { p: { kind: "openai-compat", baseUrl: "https://p.example/v1", credentialRef: "KEY" } },
      models: [{ provider: "p", id: "m1", tags: ["writing-code"], context: 8192 }],
      agent: { model: "p/m1", maxSteps: 2, tools: ["read_file"] },
      paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
    }),
    env: { ASTRO_HOME: home },
  });
}

interface App {
  instance: ReturnType<typeof render>;
  sessionApi: SessionApi;
  /** First frame index that already carries the committed answer. */
  committed: number;
}

/** Copies of `needle` in the frame, ignoring the wrapping the composer box may introduce. */
function copies(frames: readonly string[], needle: string, from = 0): number[] {
  return frames.slice(from).map((frame) => frame.replace(/\s+/g, " ").split(needle).length - 1);
}

/** One copy per frame: `0` means the transcript left the screen. Counts >1 are not
 * meaningful here — Ink's debug path resets the static accumulator on remount, so a
 * reprint is indistinguishable from a first print; remount detection lives in
 * tests/tui-static-render-count.test.tsx (#920). */
function expectOncePerFrame(app: App, marker: string, from = 0): void {
  const seen = copies(app.instance.frames, marker, from);
  const scope = `copies of "${marker}" from frame ${from}`;
  // An empty slice would compare "" to "" and pass silently: no frame is never a pass.
  if (seen.length === 0) throw new Error(`${scope}: no captured frame to check`);
  expect(seen, scope).toEqual(seen.map(() => 1));
}

/** The committed transcript is in every frame exactly once: never unmounted, never reprinted. */
function expectCommittedOncePerFrame(app: App): void {
  expectOncePerFrame(app, WELCOME);
  expectOncePerFrame(app, ANSWER, app.committed);
}

function press(app: App, text: string): void {
  app.instance.stdin.write(text);
  app.instance.stdin.write("\r");
}

/** Mounts the app, commits one turn (two `<Static>` entries), and returns the frame cursor. */
async function mountWithTranscript(approvals?: ApprovalBridge): Promise<App> {
  const cwd = makeTmpDir("astro-tui-reprint-");
  const sessionApi = new SessionApi(join(cwd, ".astro"));
  const instance = render(
    <TuiApp
      session={new FakeSession()}
      cwd={cwd}
      sessionApi={sessionApi}
      manager={profileManager()}
      {...(approvals === undefined ? {} : { approvals })}
    />,
  );
  const app: App = { instance, sessionApi, committed: 0 };
  await waitFor(() => (instance.lastFrame() ?? "").includes(WELCOME), "welcome committed");
  press(app, "oi");
  await waitFor(() => (instance.lastFrame() ?? "").includes(ANSWER), "turn committed");
  app.committed = instance.frames.length;
  return app;
}

/** Opens `surface`, waits until it renders below the transcript, then closes it with esc. */
async function openAndClose(
  app: App,
  surface: { name: string; open(): void; marker: string },
): Promise<void> {
  surface.open();
  // The screen renders in the dynamic area below the transcript, so one frame has to carry
  // both. Waiting for that frame — instead of a fixed sleep — also means the screen's input
  // effect is subscribed before esc, which is what makes the close deterministic under load.
  await waitFor(
    () => {
      const frame = app.instance.lastFrame() ?? "";
      return frame.includes(surface.marker) && frame.includes(WELCOME) && frame.includes(ANSWER);
    },
    `${surface.name} open above the transcript`,
    15_000,
    () => app.instance.lastFrame() ?? "",
  );
  app.instance.stdin.write("\u001b");
  await waitFor(
    () => !(app.instance.lastFrame() ?? "").includes(surface.marker),
    `${surface.name} close`,
    15_000,
    () => app.instance.lastFrame() ?? "",
  );
}

test("/log keeps the committed transcript printed once (#907)", async () => {
  const app = await mountWithTranscript();
  try {
    await openAndClose(app, {
      name: "/log",
      open: () => press(app, "/log"),
      marker: "session log",
    });
    expectCommittedOncePerFrame(app);
  } finally {
    app.instance.unmount();
    app.sessionApi.close();
  }
}, 20_000);

test("/config keeps the committed transcript printed once (#907)", async () => {
  const app = await mountWithTranscript();
  try {
    await openAndClose(app, {
      name: "/config",
      open: () => press(app, "/config"),
      marker: "Configuration",
    });
    expectCommittedOncePerFrame(app);
  } finally {
    app.instance.unmount();
    app.sessionApi.close();
  }
}, 20_000);

test("/providers keeps the committed transcript printed once (#907)", async () => {
  const app = await mountWithTranscript();
  try {
    await openAndClose(app, {
      name: "/providers",
      open: () => press(app, "/providers"),
      marker: "Providers",
    });
    expectCommittedOncePerFrame(app);
  } finally {
    app.instance.unmount();
    app.sessionApi.close();
  }
}, 20_000);

test("/sessions keeps the committed transcript printed once (#907)", async () => {
  const app = await mountWithTranscript();
  try {
    await openAndClose(app, {
      name: "/sessions",
      open: () => press(app, "/sessions"),
      marker: "Sessions",
    });
    expectCommittedOncePerFrame(app);
  } finally {
    app.instance.unmount();
    app.sessionApi.close();
  }
}, 20_000);

test("the model picker keeps the committed transcript printed once (#907)", async () => {
  const app = await mountWithTranscript();
  try {
    await openAndClose(app, {
      name: "/model",
      open: () => press(app, "/model"),
      marker: "search:",
    });
    expectCommittedOncePerFrame(app);
  } finally {
    app.instance.unmount();
    app.sessionApi.close();
  }
}, 20_000);

test("the terms screen keeps the committed transcript printed once (#907)", async () => {
  const app = await mountWithTranscript();
  try {
    await openAndClose(app, {
      name: "/terms",
      open: () => press(app, "/terms"),
      marker: "[enter] close",
    });
    expectCommittedOncePerFrame(app);
  } finally {
    app.instance.unmount();
    app.sessionApi.close();
  }
}, 20_000);

test("the diff overlay keeps the committed transcript printed once (#907)", async () => {
  const approvals = createApprovalBridge();
  const app = await mountWithTranscript(approvals);
  try {
    const decision = approvals.approveTool({
      name: "edit", action: "edit", mode: "ask",
      diff: { path: "src/a.ts", content: "@@ -1 +1 @@\n-old\n+new\n" },
    });
    await waitFor(() => (app.instance.lastFrame() ?? "").includes("tab shows"), "diff question");
    await openAndClose(app, {
      name: "diff",
      open: () => app.instance.stdin.write("\t"),
      marker: "diff · src/a.ts",
    });
    expectCommittedOncePerFrame(app);
    app.instance.stdin.write("s");
    app.instance.stdin.write("\r");
    expect(await decision).toBe("once");
  } finally {
    app.instance.unmount();
    app.sessionApi.close();
  }
}, 20_000);
