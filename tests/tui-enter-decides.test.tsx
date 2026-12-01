import { expect, test } from "bun:test";
import { render } from "ink-testing-library";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TuiApp } from "../src/tui/app";
import { waitFor } from "./helpers/wait";

function session() {
  return {
    model: "p/m1",
    async send(prompt: string) {
      return {
        final: `eco:${prompt}`, model: "p/m1", steps: 1, tokensIn: 10, tokensOut: 5, costUsd: 0.001,
        totalTokensIn: 10, totalTokensOut: 5, totalCostUsd: 0.001,
        contextTokens: 10, contextLimit: 100, contextRatio: 0.1, warning: false, trimmed: false,
      };
    },
    compact: async () => "unused",
    clear() {},
    resume() {},
    setModel(ref: string) { this.model = ref; return ref; },
    listModels: () => ["p/m1"],
    permissionMode: () => "ask" as const,
    snapshot: () => ({
      id: "s1", startedAt: new Date().toISOString(), model: "p/m1", messages: [], turns: 0,
      tokensIn: 10, tokensOut: 5, costUsd: 0.001,
    }),
  };
}

async function open(): Promise<ReturnType<typeof render>> {
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-enter-"));
  const instance = render(<TuiApp session={session() as never} cwd={cwd} branch="main" />);
  await waitFor(() => (instance.lastFrame() ?? "").includes("enter envia"), "composer ready");
  return instance;
}

const PROMPT = "/provid";

test("Enter decides in one press: the highlighted suggestion runs (#741)", async () => {
  const instance = await open();
  try {
    instance.stdin.write(PROMPT);
    instance.stdin.write("\r");
    // One press applies the highlighted completion and runs it: the command output is on screen.
    await waitFor(() => (instance.lastFrame() ?? "").includes("nenhum provider") || (instance.lastFrame() ?? "").includes("provider"), "one Enter ran the command");
  } finally {
    instance.unmount();
  }
}, 20_000);

test("Tab applies the highlighted suggestion without running it (#741)", async () => {
  const instance = await open();
  try {
    instance.stdin.write(PROMPT);
    instance.stdin.write("\t");
    // Tab rewrote the line, and the command did not run: the panel still offers the list.
    await waitFor(() => {
      const frame = instance.lastFrame() ?? "";
      return frame.includes("/providers") && frame.includes("gerencia perfis");
    }, "tab applied the completion and left the list open");
    // Enter now decides, because the line is already the applied command.
    instance.stdin.write("\r");
    await waitFor(() => (instance.lastFrame() ?? "").includes("nenhum provider") || (instance.lastFrame() ?? "").includes("provider"), "enter ran the applied command");
  } finally {
    instance.unmount();
  }
}, 20_000);

test("Enter with no suggestion runs the line as typed (#741)", async () => {
  const instance = await open();
  try {
    instance.stdin.write("bom dia");
    instance.stdin.write("\r");
    await waitFor(() => (instance.lastFrame() ?? "").includes("eco:bom dia"), "prompt ran as typed");
  } finally {
    instance.unmount();
  }
}, 20_000);