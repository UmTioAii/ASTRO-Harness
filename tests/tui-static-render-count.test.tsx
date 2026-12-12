/**
 * #920: proves the transcript `<Static>` renders each entry once and keeps
 * rendering once while a full screen opens and closes. The seam counts render
 * calls per entry id; a remount re-renders every entry, so the counts would grow.
 */
import { expect, test } from "bun:test";
import { render } from "ink-testing-library";
import { Text } from "ink";
import { join } from "node:path";
import { makeTmpDir } from "./tmp";
import { SessionApi } from "../src/chat/session-api";
import { AppFrame, type AppFrameProps } from "../src/tui/app-frame";
import { TuiApp, WELCOME } from "../src/tui/app";
import { createConsentBridge } from "../src/tui/consent-bridge";
import { getThemeColors } from "../src/tui/theme";
import { waitFor } from "./helpers/wait";

const at = "2026-12-12T12:00:00.000Z";

function fakeSession(mode: "ask" | "bypass" = "ask") {
  return {
    model: "p/m1",
    async send(prompt: string) {
      return {
        final: `eco:${prompt}`, model: "p/m1", steps: 1, tokensIn: 10, tokensOut: 5, costUsd: 0.001,
        totalTokensIn: 10, totalTokensOut: 5, totalCostUsd: 0.001,
        contextTokens: 10, contextLimit: 100, contextRatio: 0.1, warning: false, trimmed: false,
      };
    },
    compact: () => Promise.resolve("unused"),
    clear: () => Promise.resolve(),
    resume: () => Promise.resolve(),
    setModel(ref: string) { this.model = ref; return ref; },
    listModels: () => ["p/m1"],
    listModelInfo: () => [{ ref: "p/m1", provider: "p", id: "m1", tags: [], context: 8192, status: "active" }],
    providerName: () => "p",
    permissionMode: () => mode,
    snapshot: () => ({
      id: "s1", startedAt: at, model: "p/m1", messages: [], turns: 0,
      tokensIn: 10, tokensOut: 5, costUsd: 0.001,
    }),
  };
}

test("each transcript entry renders once and survives opening a screen (#920)", async () => {
  const cwd = makeTmpDir("astro-static-count-");
  const sessionApi = new SessionApi(join(cwd, ".astro"));
  const counts = new Map<string, number>();
  const instance = render(
    <TuiApp
      session={fakeSession() as never}
      cwd={cwd}
      sessionApi={sessionApi}
      onEntryRender={(id) => counts.set(id, (counts.get(id) ?? 0) + 1)}
    />,
  );
  try {
    await waitFor(() => (instance.lastFrame() ?? "").includes(WELCOME), "welcome committed");
    instance.stdin.write("oi");
    instance.stdin.write("\r");
    await waitFor(() => (instance.lastFrame() ?? "").includes("eco:oi"), "turn committed");

    expect(counts.size).toBeGreaterThan(0);
    expect([...counts.entries()].filter(([, n]) => n !== 1)).toEqual([]);

    const before = new Map(counts);
    instance.stdin.write("/log");
    instance.stdin.write("\r");
    await waitFor(() => (instance.lastFrame() ?? "").includes("session log"), "log open");
    instance.stdin.write("\u001b");
    await waitFor(() => !(instance.lastFrame() ?? "").includes("session log"), "log close");

    // A remount of AppFrame re-renders every entry; the seam would report more
    // than one render for an id that already had one.
    expect([...counts.entries()].filter(([id, n]) => n !== (before.get(id) ?? 0))).toEqual([]);
  } finally {
    instance.unmount();
    sessionApi.close();
  }
}, 20_000);

test("the consent overlay keeps the frame mounted (#920)", async () => {
  const cwd = makeTmpDir("astro-consent-frame-");
  const sessionApi = new SessionApi(join(cwd, ".astro"));
  const consent = createConsentBridge();
  const counts = new Map<string, number>();
  const folder = "/tmp/astro-untrusted-folder";
  const instance = render(
    <TuiApp
      session={fakeSession() as never}
      cwd={cwd}
      sessionApi={sessionApi}
      consentBridge={consent}
      onEntryRender={(id) => counts.set(id, (counts.get(id) ?? 0) + 1)}
    />,
  );
  try {
    await waitFor(() => (instance.lastFrame() ?? "").includes(WELCOME), "welcome committed");
    instance.stdin.write("oi");
    instance.stdin.write("\r");
    await waitFor(() => (instance.lastFrame() ?? "").includes("eco:oi"), "turn committed");

    expect(counts.size).toBeGreaterThan(0);
    const before = new Map(counts);
    const pending = consent.ask(folder);
    await waitFor(() => (instance.lastFrame() ?? "").includes("astro-untrusted-folder"), "consent open");
    consent.answer(true);
    await pending;
    await waitFor(() => !(instance.lastFrame() ?? "").includes("astro-untrusted-folder"), "consent close");

    expect([...counts.entries()].filter(([id, n]) => n !== (before.get(id) ?? 0))).toEqual([]);
  } finally {
    instance.unmount();
    sessionApi.close();
  }
}, 20_000);

test("the bypass banner stays visible while a screen is open (#920)", async () => {
  const cwd = makeTmpDir("astro-banner-screen-");
  const sessionApi = new SessionApi(join(cwd, ".astro"));
  const instance = render(
    <TuiApp session={fakeSession("bypass") as never} cwd={cwd} sessionApi={sessionApi} />,
  );
  try {
    const BANNER = "bypass active";
    await waitFor(() => (instance.lastFrame() ?? "").includes(BANNER), "banner visible");

    instance.stdin.write("/log");
    instance.stdin.write("\r");
    await waitFor(() => (instance.lastFrame() ?? "").includes("session log"), "log open");
    expect(instance.lastFrame() ?? "").toContain(BANNER);

    instance.stdin.write("\u001b");
    await waitFor(() => !(instance.lastFrame() ?? "").includes("session log"), "log close");
    expect(instance.lastFrame() ?? "").toContain(BANNER);
  } finally {
    instance.unmount();
    sessionApi.close();
  }
}, 20_000);

function frameProps(extra: Partial<AppFrameProps> = {}): AppFrameProps {
  return {
    width: 80,
    entries: [],
    showIdentity: false,
    identityView: { state: { kind: "empty" } },
    historyLimit: 200,
    liveRows: 0,
    timelineExpanded: false,
    verbosity: "normal",
    colors: getThemeColors("dark"),
    toasts: [],
    queued: 0,
    mode: "default",
    input: "",
    inputLines: [],
    composerMark: ">",
    busy: false,
    suggestions: [],
    selectedIndex: 0,
    win: { columns: 80, rows: 24 },
    footerModel: "p/m1",
    footerPlace: "local",
    costUsd: null,
    ...extra,
  } as unknown as AppFrameProps;
}

function frameWithQuestion(index: number, total: number): string {
  const props = frameProps({
    // `index` is zero-based, as `question-bridge.ts` creates it.
    pendingQuestion: {
      question: {
        id: "q1",
        header: "approval",
        question: "run it?",
        options: [{ label: "yes", description: "run" }],
        multiple: false,
      },
      index,
      total,
      resolve: () => undefined,
      dismiss: () => undefined,
    },
    screen: <Text>screen body</Text>,
  });
  const instance = render(<AppFrame {...props} />);
  try {
    return instance.lastFrame() ?? "";
  } finally {
    instance.unmount();
  }
}

test("a pending question shows a marker while a screen is open (#920)", () => {
  const single = frameWithQuestion(0, 1);
  expect(single).toContain("… 1 pending question");
  expect(single).toContain("screen body");

  // Three questions, the second one showing: two remain from the current one.
  expect(frameWithQuestion(1, 3)).toContain("… 2 pending questions");
});

test("a key-forced remount grows the render counts, so the seam detects it (#920)", () => {
  // AC1 probe: changing `key` remounts AppFrame, every `<Static>` entry re-renders
  // and the per-id counts grow — so the render-once invariant above fails if the
  // frame ever remounts mid-session.
  const counts = new Map<string, number>();
  const props = frameProps({
    entries: [{ id: "probe-1", kind: "info", text: "probe entry" }],
    onEntryRender: (id: string) => counts.set(id, (counts.get(id) ?? 0) + 1),
  });
  const instance = render(<AppFrame key="a" {...props} />);
  try {
    expect(counts.get("probe-1")).toBe(1);
    instance.rerender(<AppFrame key="b" {...props} />);
    expect(counts.get("probe-1")).toBeGreaterThan(1);
  } finally {
    instance.unmount();
  }
});
