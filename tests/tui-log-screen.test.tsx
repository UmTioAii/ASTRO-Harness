import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { render } from "ink-testing-library";
import { LogScreen } from "../src/tui/log-screen";
import { getThemeColors } from "../src/tui/theme";
import { statusLine } from "../src/chat/repl";
import type { TurnResult } from "../src/chat/agent-session";

const colors = getThemeColors("dark");

async function waitFor(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timeout esperando o input");
}

test("LogScreen mostra o cabeçalho da sessão (com endpoint) e as linhas do buffer (#514)", () => {
  const instance = render(
    <LogScreen
      colors={colors}
      header="ASTRO v1.2.3 · p/m1 · endpoint https://p.example/v1"
      lines={["turno concluído · 1 step(s)", "[p/m1] 1 step(s) · 10/5 tokens"]}
      onClose={() => {}}
    />,
  );
  try {
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("log da sessão");
    expect(frame).toContain("ASTRO v1.2.3 · p/m1 · endpoint https://p.example/v1");
    expect(frame).toContain("turno concluído · 1 step(s)");
    expect(frame).toContain("[p/m1] 1 step(s) · 10/5 tokens");
  } finally {
    instance.unmount();
  }
});

test("LogScreen re-sanitiza as linhas no render (defesa em depth, I-03) (#514)", () => {
  const instance = render(
    <LogScreen colors={colors} header="ASTRO v1.2.3 · p/m1 · endpoint -" lines={["falha token=abcdef123456"]} onClose={() => {}} />,
  );
  try {
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("[REDACTED]");
    expect(frame).not.toContain("abcdef123456");
  } finally {
    instance.unmount();
  }
});

test("LogScreen com buffer vazio avisa; esc e ctrl+c fecham (#514)", async () => {
  let closed = 0;
  const instance = render(
    <LogScreen colors={colors} header="ASTRO v1.2.3 · p/m1 · endpoint -" lines={[]} onClose={() => { closed++; }} />,
  );
  try {
    expect(instance.lastFrame() ?? "").toContain("log vazio");
    instance.stdin.write("\u001b");
    await waitFor(() => closed === 1);
    instance.stdin.write("\u0003");
    await waitFor(() => closed === 2);
  } finally {
    instance.unmount();
  }
});

test("LogScreen renderiza servedModels do turno no /log e suprime o canary (PL-7, #668)", () => {
  const canary = randomBytes(20).toString("hex"); // runtime-built opaque canary
  const pl7Turn = (servedModels: string[]): TurnResult => ({
    final: "ok", model: "p/m1", steps: 1, tokensIn: 10, tokensOut: 5, costUsd: null,
    totalTokensIn: 10, totalTokensOut: 5, totalCostUsd: null,
    contextTokens: 15, contextLimit: 100, contextRatio: 0.15, warning: false, trimmed: false,
    servedModels, // PL-7: required on TurnResult (RED until it lands)
  });
  const instance = render(
    <LogScreen
      colors={colors}
      header="ASTRO v1.2.3 · p/m1 · endpoint -"
      lines={[statusLine(pl7Turn(["p/a1", "q/b1"])), statusLine(pl7Turn([`x-${canary}`]))]}
      onClose={() => {}}
    />,
  );
  try {
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("p/a1"); // RED on HEAD: served identities not rendered
    expect(frame).toContain("q/b1");
    expect(frame.indexOf("p/a1")).toBeLessThan(frame.indexOf("q/b1"));
    expect(frame).not.toContain(canary); // unsafe identity suppressed, never copied
  } finally {
    instance.unmount();
  }
});
