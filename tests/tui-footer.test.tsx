import { expect, test } from "bun:test";
import { render } from "ink-testing-library";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { budgetColor, footerBase, modeBanner, modeColor, packageVersion } from "../src/tui/footer";
import { TuiApp } from "../src/tui/app";
import { composerHint } from "../src/tui/composer";
import { FooterView } from "../src/tui/footer-view";
import { getThemeColors } from "../src/tui/theme";
import { displayWidth } from "../src/tui/viewport";
import { waitFor } from "./helpers/wait";

const colors = getThemeColors("dark");

test("packageVersion lê a versão semântica do package.json (#274)", () => {
  expect(packageVersion()).toMatch(/^\d+\.\d+\.\d+/);
});

test("footerBase só mostra campos com valor (#480)", () => {
  expect(footerBase({ place: "~", tokensIn: 0, tokensOut: 0, costUsd: null })).toBe("~");
  // #594: the conversation carries no turn counter; tokens and cost stay.
  expect(footerBase({ place: "~", tokensIn: 10, tokensOut: 5, costUsd: 0.5 }))
    .toBe("~ · 10/5 tokens · US$ 0.500000");
  expect(footerBase({ place: "~", tokensIn: 1, tokensOut: 0, costUsd: null }))
    .toBe("~ · 1/0 tokens");
});

test("modeColor: só bypass usa cor de alerta (#270)", () => {
  expect(modeColor("bypass", colors)).toBe(colors.error);
  expect(modeColor("allow-edits", colors)).toBeUndefined();
  expect(modeColor("ask", colors)).toBeUndefined();
  expect(modeColor(undefined, colors)).toBeUndefined();
});

test("modeBanner: only bypass names the host risk, in English (#270, #714)", () => {
  const banner = modeBanner("bypass");
  expect(banner).toMatch(/host/);
  expect(banner).toMatch(/no per-command review/);
  expect(modeBanner("allow-edits")).toBeUndefined();
  expect(modeBanner("ask")).toBeUndefined();
  expect(modeBanner(undefined)).toBeUndefined();
});

test("budgetColor: teto em erro, aviso em warning, resto sem cor (#480)", () => {
  expect(budgetColor({ warning: false, exhausted: false, ceilingHit: true }, colors)).toBe(colors.error);
  expect(budgetColor({ warning: false, exhausted: true, ceilingHit: false }, colors)).toBe(colors.error);
  expect(budgetColor({ warning: true, exhausted: false, ceilingHit: false }, colors)).toBe(colors.warning);
  expect(budgetColor({ warning: false, exhausted: false, ceilingHit: false }, colors)).toBeUndefined();
});

test("o modelo no footer passa pela redação (I-03, #663)", async () => {
  const secret = "sk-abcdefghijklmnop123456";
  const model = `p/${secret}`;
  const session = {
    model,
    snapshot: () => ({
      id: "s1", startedAt: "2026-11-24T12:00:00.000Z", model,
      messages: [], turns: 0, tokensIn: 0, tokensOut: 0, costUsd: 0.001,
    }),
    permissionMode: () => "ask" as const,
    providerName: () => "p",
    listModels: () => [model],
    // The composer screen only needs the session contract; no turn runs here.
    async send() { throw new Error("não usado"); },
    compact: async () => "não usado",
    clear: () => Promise.resolve(),
    resume: () => Promise.resolve(),
    setModel: (ref: string) => ref,
  };
  const instance = render(<TuiApp session={session as never} cwd={mkdtempSync(join(tmpdir(), "astro-tui-footer-secret-"))} />);
  try {
    await new Promise((resolve) => setTimeout(resolve, 50));
    const frame = instance.lastFrame() ?? "";
    expect(frame).not.toContain(secret);
    expect(frame).toContain("p/[REDACTED]");
  } finally {
    instance.unmount();
  }
}, 15_000);

// --- #914 (RED): provider segment before the model plus a key-hint segment; one row >= 100 cols ---

const PROVIDER = "acme";
const MODEL = "m1";

/** Newline key the composer advertises in this environment (#913: `ctrl+j`, `shift+enter` under kitty). */
const NEWLINE_KEY = (composerHint(false).match(/ctrl\+j|shift\+enter/) ?? ["ctrl+j"])[0]!;

const stripAnsi = (line: string): string => line.replace(/\u001b\[[0-9;]*m/g, "");

function footerSession() {
  return {
    model: MODEL,
    snapshot: () => ({
      id: "s1", startedAt: "2026-11-24T12:00:00.000Z", model: MODEL, messages: [], turns: 0,
      tokensIn: 0, tokensOut: 0, costUsd: 0.001,
    }),
    permissionMode: () => "ask" as const,
    providerName: () => PROVIDER,
    listModels: () => [MODEL],
    // The composer screen only needs the session contract; no turn runs here.
    async send() { throw new Error("not used"); },
    compact: async () => "not used",
    clear: () => Promise.resolve(),
    resume: () => Promise.resolve(),
    setModel: (ref: string) => ref,
  };
}

/** Renders the app at `width` columns; resolves once the resize landed and the composer is ready. */
async function renderFooterAt(width: number) {
  const instance = render(<TuiApp session={footerSession() as never} cwd="/tmp/astro" />);
  Object.defineProperty(instance.stdout, "columns", { get: () => width, configurable: true });
  instance.stdout.emit("resize");
  await waitFor(
    () => (instance.lastFrame() ?? "").split("\n").some((line) => displayWidth(line) === width),
    `frame at ${width} columns`,
    20_000,
  );
  await waitFor(() => (instance.lastFrame() ?? "").includes("enter sends"), "composer ready", 20_000);
  return instance;
}

/** The footer rows: every frame line below the composer hint. */
function footerLines(frame: string): string[] {
  const lines = frame.replace(/\n+$/, "").split("\n");
  const hint = lines.findIndex((line) => line.includes("enter sends"));
  return lines.slice(hint + 1);
}

test("at 120 columns the footer carries the provider before the model and the key hints (#914)", async () => {
  const instance = await renderFooterAt(120);
  try {
    const lines = footerLines(instance.lastFrame() ?? "");
    expect(lines).toHaveLength(1);
    const raw = lines[0] ?? "";
    const text = stripAnsi(raw);
    const providerAt = text.indexOf(PROVIDER);
    const modelAt = text.indexOf(MODEL);
    expect(providerAt).toBeGreaterThanOrEqual(0);
    expect(modelAt).toBeGreaterThan(providerAt);
    for (const token of ["/help", "ctrl+o", "ctrl+t", "esc", NEWLINE_KEY]) {
      expect(text).toContain(token);
    }
  } finally {
    instance.unmount();
  }
}, 30_000);

test("the provider segment is tinted through the provider token and sits before the model (#914)", () => {
  // Frames carry no ANSI in the test harness (chalk level 0), so the color is proven at the
  // seam: the view must resolve the provider segment through the `tint` token callback (F11).
  const tinted: string[] = [];
  const instance = render(
    <FooterView
      provider={PROVIDER}
      model={MODEL}
      place="/tmp/astro"
      costUsd={0.001}
      mode="ask"
      colors={colors}
      tint={(key) => { tinted.push(key); return colors.accent; }}
      width={120}
    />,
  );
  try {
    const text = stripAnsi(instance.lastFrame() ?? "");
    expect(tinted).toContain(PROVIDER);
    expect(text.indexOf(PROVIDER)).toBeGreaterThanOrEqual(0);
    expect(text.indexOf(MODEL)).toBeGreaterThan(text.indexOf(PROVIDER));
  } finally {
    instance.unmount();
  }
});

test("footer row count at 80, 100 and 120 columns: two rows below 100, one row at 100+ (#914)", async () => {
  for (const [width, rows] of [[80, 2], [100, 1], [120, 1]] as const) {
    const instance = await renderFooterAt(width);
    try {
      expect(footerLines(instance.lastFrame() ?? ""), `footer rows at ${width} columns`).toHaveLength(rows);
    } finally {
      instance.unmount();
    }
  }
}, 60_000);
