import { expect, test } from "bun:test";
import { render } from "ink-testing-library";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConfigSummary } from "../src/chat/config-summary";
import { validateConfig } from "../src/core/config";
import { ProfileManager } from "../src/providers/profile-manager";
import { ConfigScreen } from "../src/tui/config-screen";
import { LogScreen } from "../src/tui/log-screen";
import { ModelPicker } from "../src/tui/model-picker";
import { modelLines, modelLinesWindow, type ModelOption } from "../src/tui/models";
import { ProviderScreen } from "../src/tui/provider-screen";
import { getThemeColors } from "../src/tui/theme";
import { clipLine, clipTextRows, displayWidth } from "../src/tui/viewport";

const colors = getThemeColors("dark");
const frameOf = (instance: ReturnType<typeof render>): string => instance.lastFrame() ?? "";
const rowsOf = (instance: ReturnType<typeof render>): number => frameOf(instance).split("\n").length;
const widestLine = (instance: ReturnType<typeof render>): number =>
  Math.max(...frameOf(instance).split("\n").map((line) => displayWidth(line)));
const model = (index: number): ModelOption => ({
  ref: `p/m${index}`, provider: "p", id: `m${index}`, tags: [], context: 8192, status: "active",
});
const summary: ConfigSummary = { configPath: "astro.config.json", maxSteps: 2, permissionMode: "ask", approvalTimeoutMs: "0", costs: [], budget: "no budget", knobs: [] };

test("the model list stays inside the viewport and marks the hidden rows (#928)", () => {
  const models = Array.from({ length: 60 }, (_, index) => model(index));
  models[3] = { ...model(3), ref: `p/${"x".repeat(300)}` };
  const lines = modelLines([{ provider: "p", models }]);
  expect(lines).toHaveLength(61);
  const window = modelLinesWindow(lines, "p/m0", 14);
  expect(window.lines).toHaveLength(14);
  expect(window.end).toBeLessThan(lines.length);

  const instance = render(
    <ModelPicker models={models} favorites={[]} recents={[]} colors={colors} onClose={() => undefined} onSelect={() => undefined} onFavorite={() => undefined} />,
  );
  const frame = frameOf(instance);
  expect(rowsOf(instance)).toBeLessThanOrEqual(24);
  expect(frame).toContain("below");
  expect(frame).toContain("p/m0");
  expect(frame).not.toContain("p/m59");
  expect(widestLine(instance)).toBeLessThanOrEqual(104);
  instance.unmount();
});

test("a long line is clipped to the content width (#928)", () => {
  const clipped = clipLine("x".repeat(300), 76);
  expect(displayWidth(clipped)).toBeLessThanOrEqual(76);
  expect(clipped.endsWith("…")).toBe(true);
  expect(clipLine("short", 76)).toBe("short");
});

test("a long message keeps its tail inside the row budget (#928)", () => {
  const clipped = clipTextRows(`${"x".repeat(900)}\n--config`, 4, 76);
  const rows = clipped.split("\n");
  expect(rows.length).toBeLessThanOrEqual(4);
  expect(rows.at(-1)).toContain("--config");
  expect(clipTextRows("short", 4, 76)).toBe("short");
});

test("a long config save error stays inside the viewport (#928)", async () => {
  const instance = render(
    <ConfigScreen
      colors={colors}
      summary={summary}
      trustedFolders={[]}
      onClose={() => undefined}
      onSaveMode={() => { throw new Error(`${"x".repeat(900)} --config`); }}
      onRevokeTrust={() => true}
    />,
  );
  instance.stdin.write("m");
  await new Promise((resolve) => setTimeout(resolve, 30));
  instance.stdin.write("\r");
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(rowsOf(instance)).toBeLessThanOrEqual(24);
  expect(frameOf(instance)).toContain("--config");
  instance.unmount();
});

test("the log screen shows the tail without passing the viewport (#928)", () => {
  const lines = Array.from({ length: 100 }, (_, index) => `line-${index}`);
  const instance = render(<LogScreen colors={colors} header="p/m1" lines={lines} onClose={() => undefined} />);
  const frame = frameOf(instance);
  expect(rowsOf(instance)).toBeLessThanOrEqual(24);
  expect(frame).toContain("line-99");
  expect(frame).not.toContain("line-0\n");
  instance.unmount();
});

test("the config screen caps the trusted-folder list (#928)", () => {
  const folders = Array.from({ length: 40 }, (_, index) => `/work/folder-${index}`);
  const instance = render(
    <ConfigScreen colors={colors} summary={summary} trustedFolders={folders} onClose={() => undefined} onSaveMode={() => undefined} onRevokeTrust={() => true} />,
  );
  const frame = frameOf(instance);
  expect(rowsOf(instance)).toBeLessThanOrEqual(24);
  expect(frame).toContain("trusted folders");
  expect(frame).toContain("more");
  expect(frame).not.toContain("/work/folder-39");
  instance.unmount();
});

test("the provider screen caps a long provider list (#928)", () => {
  const providers = Object.fromEntries(Array.from({ length: 40 }, (_, index) => [`p${index}`, { kind: "openai-compat" as const, baseUrl: `https://p${index}.example/v1`, credentialRef: `KEY_${index}` }]));
  const project = validateConfig({
    providers,
    models: [{ provider: "p0", id: "m1", tags: ["writing-code"], context: 8192 }],
    agent: { model: "p0/m1", maxSteps: 1, tools: [] },
    paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
  });
  const manager = new ProfileManager({ project, env: { ASTRO_HOME: mkdtempSync(join(tmpdir(), "astro-caps-provider-")) } });
  const instance = render(
    <ProviderScreen manager={manager} colors={colors} currentModel="p0/m1" onClose={() => undefined} onActivate={() => undefined} />,
  );
  const frame = frameOf(instance);
  expect(rowsOf(instance)).toBeLessThanOrEqual(24);
  expect(frame).toContain("more");
  expect(frame).not.toContain("p39");
  instance.unmount();
});
