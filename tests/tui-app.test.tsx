import { expect, test } from "bun:test";
import { render } from "ink-testing-library";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";
import { TuiApp } from "../src/tui/app";
import { SessionStore, type SessionRecord } from "../src/chat/store";
import { SessionApi } from "../src/chat/session-api";
import type { ChatSession } from "../src/chat/repl";
import type { ModelInfo, SendTurnOptions, SessionSnapshot, TurnResult } from "../src/chat/agent-session";
import { ProfileManager } from "../src/providers/profile-manager";
import { globalTuiConfigPath, projectTuiConfigPath } from "../src/home-layout";
import { validateConfig } from "../src/core/config";
import type { ConfigSummary } from "../src/chat/config-summary";
import { BudgetExceededError, type BudgetStatus } from "../src/budget";
import type { QuotaStatus } from "../src/quota";
import type { PermissionMode } from "../src/permissions";
import { canonicalFolder, TrustedFolders } from "../src/trust";
import { createApprovalBridge } from "../src/tui/approvals";
import { createQuestionBridge } from "../src/tui/question-bridge";
import { ProviderError } from "../src/providers/types";
import type { TurnEvent } from "../src/chat/turn-events";
import { saveTuiConfig } from "../src/tui/theme";
import { TurnGate, waitFor } from "./helpers/wait";

class FakeSession implements ChatSession {
  model = "p/m1";
  sent: string[] = [];
  cleared = 0;
  failNext = false;
  /** When set, a turn parks here until the test releases it (#628), so in-flight frames stay observable. */
  gate: TurnGate | undefined;
  compact(): Promise<string> {
    return Promise.resolve("não usado");
  }
  async send(prompt: string, signal?: AbortSignal): Promise<TurnResult> {
    this.sent.push(prompt);
    if (this.gate !== undefined) await this.gate.enter();
    if (this.failNext) {
      this.failNext = false;
      throw new Error("boom");
    }
    void signal;
    return {
      final: `eco:${prompt}`, model: this.model, steps: 1, tokensIn: 10, tokensOut: 5, costUsd: 0.001,
      totalTokensIn: 10 * this.sent.length, totalTokensOut: 5 * this.sent.length,
      totalCostUsd: 0.001 * this.sent.length, contextTokens: 10, contextLimit: 100, contextRatio: 0.1,
      warning: false, trimmed: false, servedModels: [],
    };
  }
  clear(): Promise<void> {
    this.cleared++;
    return Promise.resolve();
  }
  setModel(ref: string): string {
    this.model = ref;
    return ref;
  }
  listModels(): string[] {
    return ["p/m1"];
  }
  listModelInfo(): ModelInfo[] {
    return [
      {
        ref: "p/m1", provider: "p", id: "m1", tags: ["writing-code"], context: 8192, status: "active",
        price: { inputPerM: 1, outputPerM: 2, fonte: "test", verificado: true },
      },
      { ref: "p/m2", provider: "p", id: "m2", tags: [], context: 4096, status: "active" },
    ];
  }
  listProviders() {
    return [{ name: "p", kind: "openai-compat", credentialRef: "KEY", quotaDomain: "default", models: ["m1"] }];
  }
  setProvider(name: string): string {
    return `${name}/m1`;
  }
  healthCalls = 0;
  health() {
    this.healthCalls++;
    return Promise.resolve({
      status: "degraded" as const,
      checks: [{ name: "provider:p", status: "ok" as const, latencyMs: 5 }],
    });
  }
  providerName(): string {
    return this.model.split("/")[0]!;
  }
  resumed: string[] = [];
  resumedFrom: { id: string; startedAt: string } | undefined;
  resume(snapshot: SessionSnapshot): Promise<void> {
    this.resumed.push(snapshot.id);
    this.resumedFrom = { id: snapshot.id, startedAt: snapshot.startedAt };
    return Promise.resolve();
  }
  snapshot(): SessionSnapshot {
    return {
      id: "s1", startedAt: "2026-10-28T12:00:00.000Z", model: this.model,
      messages: [{ role: "user", content: "x" }], turns: this.sent.length,
      tokensIn: 10 * this.sent.length, tokensOut: 5 * this.sent.length, costUsd: 0.001,
      ...(this.resumedFrom === undefined ? {} : { resumedFrom: this.resumedFrom }),
    };
  }
  close(): Promise<void> { return Promise.resolve(); }
}

/** A status bar quebra linha em terminais estreitos; normaliza antes de procurar. */
function frameHas(instance: ReturnType<typeof render>, text: string): boolean {
  return (instance.lastFrame() ?? "").replace(/\s+/g, " ").includes(text);
}

/** The frame as it stands when a wait fails (#721): the failure message carries it. */
function lastFrameOf(instance: ReturnType<typeof render>): string {
  return (instance.lastFrame() ?? "").replace(/\s+/g, " ").trim();
}

test("o banner saiu: a identidade vem da zona vazia da timeline (#595)", async () => {
  const session = new FakeSession();
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-identity-"));
  const instance = render(<TuiApp session={session} cwd={cwd} />);
  try {
    await waitFor(() => frameHas(instance, "astro · /help"));
    const frame = instance.lastFrame() ?? "";
    // No version/provider/health header line survives: the wordmark is the empty-state identity zone.
    expect(frame).not.toMatch(/ASTRO v\d+\.\d+\.\d+/);
    expect(frame).not.toContain("· n/a");
    expect(frame).not.toContain("https://");
    // The empty state still opens with the identity zone (5-row lockup, F6) and the welcome line.
    expect(frame).toContain("▄███▄");
    expect(frame).toContain("astro · /help");
    // Zone 4 keeps the model and the mode.
    expect(frame).toContain("p/m1");
    expect(frame).toMatch(/\bask$/m);
  } finally {
    instance.unmount();
  }
});

class BypassSession extends FakeSession {
  permissionMode(): PermissionMode {
    return "bypass";
  }
}

// The timeout matches the `waitFor` default: a slower runner stretches the wait
// instead of killing the test before the frame arrives (#721).
test("footer mostra o modo de permissão ativo; bypass aparece só no footer (#270, #480)", async () => {
  const session = new BypassSession();
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-mode-"));
  const instance = render(<TuiApp session={session} cwd={cwd} />);
  try {
    await waitFor(() => frameHas(instance, "bypass"), "bypass", 15_000, () => lastFrameOf(instance));
    const frame = (instance.lastFrame() ?? "").replace(/\s+/g, " ");
    expect(frame).toMatch(/\bbypass$/m);
    // o header não repete o modo (#480)
    const topo = (instance.lastFrame() ?? "").split("\n").slice(0, 3).join(" ");
    expect(topo).not.toContain("bypass");
  } finally {
    instance.unmount();
  }
}, 20_000);

test("sessão sem permissionMode cai no default ask no footer (#270)", async () => {
  const session = new FakeSession();
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-mode-"));
  const instance = render(<TuiApp session={session} cwd={cwd} />);
  try {
    await waitFor(() => frameHas(instance, "ask"), "footer frame", 15_000, () => lastFrameOf(instance));
    expect((instance.lastFrame() ?? "").replace(/\s+/g, " ")).toMatch(/\bask$/m);
  } finally {
    instance.unmount();
  }
}, 20_000);

test("mostra boas-vindas, status e responde um turno", async () => {
  const session = new FakeSession();
  const instance = render(<TuiApp session={session} cwd="/tmp/astro" branch="main" />);
  try {
    expect(instance.lastFrame()).toContain("astro · /help");
    expect(instance.lastFrame()).toContain("/tmp/astro (main)");
    expect(instance.lastFrame()).toContain("p/m1");

    instance.stdin.write("olá");
    instance.stdin.write("\r");
    await waitFor(() => instance.lastFrame()?.includes("eco:olá") === true);
    expect(session.sent).toEqual(["olá"]);
    expect(instance.lastFrame()).not.toMatch(/turno\(s\)/);
    expect(instance.lastFrame()).toContain("US$");
  } finally {
    instance.unmount();
  }
}, 20_000);

test("a saúde do provider vai para o /log após troca de provider (#514)", async () => {
  const session = new FakeSession();
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-health-"));
  const instance = render(<TuiApp session={session} cwd={cwd} />);
  try {
    await waitFor(() => frameHas(instance, "enter sends"));
    expect(session.healthCalls).toBe(0);
    instance.stdin.write("/provider use p");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "provider: p/m1"));
    expect(session.healthCalls).toBe(1);
    instance.stdin.write("/log");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "health: p ok"));
  } finally {
    instance.unmount();
  }
});

test("saúde de um provider não é reaproveitada por outro após /model", async () => {
  const session = new FakeSession();
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-health-stale-"));
  const instance = render(<TuiApp session={session} cwd={cwd} />);
  try {
    instance.stdin.write("/provider use p");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "provider: p/m1"));
    instance.stdin.write("/model p2/m2");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "model: p2/m2"));
    expect(session.healthCalls).toBe(1);
    // Only the checked provider has a health line; p2 never inherits p's state.
    instance.stdin.write("/log");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "health: p ok"));
    expect(frameHas(instance, "health: p2")).toBe(false);
  } finally {
    instance.unmount();
  }
});

test("comandos /help, /model e /clear aparecem no painel", async () => {
  const session = new FakeSession();
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-help-"));
  const instance = render(<TuiApp session={session} cwd={cwd} />);
  try {
    instance.stdin.write("/help");
    instance.stdin.write("\r");
    await waitFor(() => instance.lastFrame()?.includes("Session:") === true); // first #917 help group

    instance.stdin.write("/model p/m2");
    instance.stdin.write("\r");
    await waitFor(() => instance.lastFrame()?.includes("model: p/m2") === true);

    instance.stdin.write("/clear");
    instance.stdin.write("\r");
    await waitFor(() => instance.lastFrame()?.includes("context cleared") === true);
    expect(session.cleared).toBe(1);
  } finally {
    instance.unmount();
  }
});

test("falha ao gravar o estado da TUI não derruba a TUI", async () => {
  // home privativo: o tui.json global vira um diretório e a gravação de lastModel/lastProvider falha (#1027)
  const savedHome = process.env.ASTRO_HOME;
  process.env.ASTRO_HOME = mkdtempSync(join(tmpdir(), "astro-tui-bad-home-"));
  mkdirSync(join(process.env.ASTRO_HOME, "tui.json"));
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-bad-config-"));
  const instance = render(<TuiApp session={new FakeSession()} cwd={cwd} />);
  try {
    instance.stdin.write("/model p/m2");
    instance.stdin.write("\r");
    await waitFor(() => instance.lastFrame()?.includes("model: p/m2") === true);
    await waitFor(() => instance.lastFrame()?.includes("error:") === true);
  } finally {
    instance.unmount();
    process.env.ASTRO_HOME = savedHome;
  }
});

test("ctrl+c durante o turno aborta e encerra depois", async () => {
  class Slow extends FakeSession {
    aborted = false;
    override async send(_prompt: string, signal?: AbortSignal): Promise<TurnResult> {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 5000);
        signal?.addEventListener("abort", () => {
          this.aborted = true;
          clearTimeout(timer);
          reject(new Error("cancelado"));
        });
      });
      return { ...(await super.send("depois")) };
    }
  }
  const session = new Slow();
  let exits = 0;
  const instance = render(<TuiApp session={session} cwd="/tmp/astro" onExit={() => { exits++; }} />);
  try {
    instance.stdin.write("demora");
    instance.stdin.write("\r");
    await waitFor(() => instance.lastFrame()?.includes("▸ responding") === true || instance.lastFrame()?.includes("▸ thinking") === true);
    expect(exits).toBe(0);

    instance.stdin.write("\u0003");
    await waitFor(() => exits === 1);
    expect(session.aborted).toBe(true);
    expect(instance.lastFrame()).toContain("error: cancelado");
  } finally {
    instance.unmount();
  }
});

test("erro fatal de sessão encerra a TUI", async () => {
  class Fatal extends FakeSession {
    override async send(): Promise<TurnResult> {
      throw new Error("budget", { cause: new BudgetExceededError("limit", {} as never) });
    }
  }
  let exits = 0;
  const instance = render(<TuiApp session={new Fatal()} cwd="/tmp/astro" onExit={() => { exits++; }} />);
  try {
    instance.stdin.write("x");
    instance.stdin.write("\r");
    await waitFor(() => exits === 1);
    expect(instance.lastFrame()).toContain("error: budget");
  } finally {
    instance.unmount();
  }
}, 20_000);

test("enfileira Enter durante o turno (#560) e atualiza o status após /model", async () => {
  const session = new FakeSession();
  const gate = new TurnGate();
  session.gate = gate; // the turn parks: "pensando…" and "queue: 1" cannot be missed (#628)
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-busy-"));
  const instance = render(<TuiApp session={session} cwd={cwd} />);
  try {
    instance.stdin.write("demora");
    instance.stdin.write("\r");
    await waitFor(() => gate.parked === 1 && (frameHas(instance, "▸ responding") || frameHas(instance, "▸ thinking")), "first turn in flight");
    instance.stdin.write("outra");
    instance.stdin.write("\r");
    // #560: semântica nova — Enter durante o turno entra na fila em vez de ser descartado
    await waitFor(() => frameHas(instance, "queue: 1"), "queued Enter shown in the queue");
    expect(gate.release()).toBe(true);
    await waitFor(() => gate.parked === 1, "queued prompt started its turn");
    expect(session.sent).toEqual(["demora", "outra"]);
    gate.release();
    await waitFor(() => frameHas(instance, "eco:outra"), "queued turn answered");

    instance.stdin.write("/model p/m2");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "model: p/m2"), "status refreshed after /model");
    // #594: no turn counter in the conversation; the footer still refreshes with usage.
    expect(instance.lastFrame()).not.toMatch(/turno\(s\)/);
    expect(instance.lastFrame()).toContain("US$");
    // The old model disappears from the header/footer: the status really refreshed.
    expect(instance.lastFrame()).toContain("p/m2");
    expect(instance.lastFrame()).not.toContain("p/m1");
  } finally {
    instance.unmount();
  }
}, 20_000); // deterministic waits; the budget only bounds a regression fail (#628)

const progressSummary = (preset: "default" | "control"): ConfigSummary => ({ configPath: "/tmp/astro.config.json", maxSteps: 7, permissionMode: "ask", approvalTimeoutMs: "300000 (default)", costs: [], budget: "sem budget", knobs: [{ key: "preset", value: preset }] });

test("the conversation carries no turn, round or tool counter in any profile (#508, #594)", async () => {
  class StepSession extends FakeSession {
    preset: "default" | "control" = "control"; stepped = false; configSummary(): ConfigSummary { return progressSummary(this.preset); }
    override async send(
      prompt: string,
      signal?: AbortSignal,
      _onToken?: (text: string) => void,
      _attachments?: Parameters<ChatSession["send"]>[3],
      turn?: SendTurnOptions,
    ): Promise<TurnResult> {
      this.stepped = true;
      return super.send(prompt, signal); // parks on the gate (#628)
    }
  }
  const session = new StepSession(); const gate = new TurnGate(); session.gate = gate;
  const instance = render(<TuiApp session={session} cwd="/tmp/astro" />);
  try {
    instance.stdin.write("conte");
    instance.stdin.write("\r");
    await waitFor(() => session.stepped && gate.parked === 1 && (frameHas(instance, "▸ responding") || frameHas(instance, "▸ thinking")), "turn in flight");
    expect(frameHas(instance, "passo")).toBe(false);
    gate.release();
    await waitFor(() => frameHas(instance, "eco:conte"), "turn answered");
    expect(frameHas(instance, "passo")).toBe(false);
    expect(frameHas(instance, "step(s)")).toBe(false);
    expect(frameHas(instance, "▸ responding") || frameHas(instance, "▸ thinking")).toBe(false);
  } finally {
    instance.unmount();
  }
  const defaultSession = new StepSession(); defaultSession.preset = "default";
  const defaultGate = new TurnGate(); defaultSession.gate = defaultGate;
  const defaultInstance = render(<TuiApp session={defaultSession} cwd="/tmp/astro" />);
  try {
    defaultInstance.stdin.write("conte"); defaultInstance.stdin.write("\r");
    await waitFor(() => defaultSession.stepped && defaultGate.parked === 1 && (frameHas(defaultInstance, "▸ responding") || frameHas(defaultInstance, "▸ thinking")), "turn in flight");
    expect(frameHas(defaultInstance, "passo")).toBe(false);
    defaultGate.release();
    await waitFor(() => frameHas(defaultInstance, "eco:conte"), "turn answered");
    expect(frameHas(defaultInstance, "passo")).toBe(false);
  } finally { defaultInstance.unmount(); }
}, 20_000); // deterministic waits; the budget only bounds a regression fail (#628)

test("progresso sem evento de passo fica no estado neutro, sem número (#508)", async () => {
  const session = new FakeSession();
  const gate = new TurnGate();
  session.gate = gate;
  const instance = render(<TuiApp session={session} cwd="/tmp/astro" />);
  try {
    instance.stdin.write("conte");
    instance.stdin.write("\r");
    await waitFor(() => gate.parked === 1 && (frameHas(instance, "▸ responding") || frameHas(instance, "▸ thinking")), "turn in flight");
    expect(frameHas(instance, "passo")).toBe(false);
    gate.release();
    await waitFor(() => frameHas(instance, "eco:conte"), "turn answered");
  } finally {
    instance.unmount();
  }
}, 20_000); // deterministic waits; the budget only bounds a regression fail (#628)

test("progresso não fica visível depois de um turno com erro (#508)", async () => {
  class FailingStepSession extends FakeSession {
    configSummary(): ConfigSummary { return progressSummary("control"); }
    override async send(
      _prompt: string,
      _signal?: AbortSignal,
      _onToken?: (text: string) => void,
      _attachments?: Parameters<ChatSession["send"]>[3],
      turn?: SendTurnOptions,
    ): Promise<TurnResult> {
      await this.gate!.enter(); // parks on the gate, then fails (#628)
      throw new Error("falhou");
    }
  }
  const session = new FailingStepSession();
  const gate = new TurnGate();
  session.gate = gate;
  const instance = render(<TuiApp session={session} cwd="/tmp/astro" />);
  try {
    instance.stdin.write("conte");
    instance.stdin.write("\r");
    await waitFor(() => gate.parked === 1 && (frameHas(instance, "▸ responding") || frameHas(instance, "▸ thinking")), "turn in flight");
    gate.release();
    await waitFor(() => frameHas(instance, "error: falhou"), "failed turn reported");
    expect(frameHas(instance, "passo")).toBe(false);
    expect(frameHas(instance, "▸ responding") || frameHas(instance, "▸ thinking")).toBe(false);
  } finally {
    instance.unmount();
  }
}, 20_000); // deterministic waits; the budget only bounds a regression fail (#628)

test("falha de gravação limpa o caminho mostrado por /session", async () => {
  class Flaky extends SessionApi {
    calls = 0;
    override save(value: Parameters<SessionApi["save"]>[0]): SessionRecord {
      this.calls++;
      if (this.calls > 1) throw new Error("disco cheio");
      return super.save(value);
    }
  }
  const dir = mkdtempSync(join(tmpdir(), "astro-tui-store-"));
  const instance = render(<TuiApp session={new FakeSession()} cwd="/tmp/astro" sessionApi={new Flaky(join(dir, ".astro"))} />);
  try {
    instance.stdin.write("/save");
    instance.stdin.write("\r");
    await waitFor(() => instance.lastFrame()?.includes("session saved to") === true);

    instance.stdin.write("olá");
    instance.stdin.write("\r");
    await waitFor(() => instance.lastFrame()?.includes("error: disco cheio") === true);

    instance.stdin.write("/session");
    instance.stdin.write("\r");
    await waitFor(() => instance.lastFrame()?.includes("not saved yet") === true);
  } finally {
    instance.unmount();
  }
}, 20_000);

test("/exit encerra e erro de turno não fecha a TUI", async () => {
  const session = new FakeSession();
  let exits = 0;
  const instance = render(<TuiApp session={session} cwd="/tmp/astro" onExit={() => { exits++; }} />);
  try {
    session.failNext = true;
    instance.stdin.write("falha");
    instance.stdin.write("\r");
    await waitFor(() => instance.lastFrame()?.includes("error: boom") === true);
    expect(exits).toBe(0);

    instance.stdin.write("depois");
    instance.stdin.write("\r");
    await waitFor(() => instance.lastFrame()?.includes("eco:depois") === true);

    instance.stdin.write("/exit");
    instance.stdin.write("\r");
    await waitFor(() => exits === 1);
  } finally {
    instance.unmount();
  }
});

test("pergunta de aprovação aparece no painel e libera o turno", async () => {
  const bridge = createApprovalBridge();
  const instance = render(<TuiApp session={new FakeSession()} cwd="/tmp/astro" approvals={bridge} />);
  try {
    const decision = bridge.approveSwap({
      run: "r", from: { provider: "a", model: "m1" }, to: { provider: "b", model: "m2" }, reason: "fallback",
    });
    await waitFor(() => instance.lastFrame()?.includes("approve? [s/N]") === true);
    instance.stdin.write("s");
    instance.stdin.write("\r");
    expect(await decision).toBe(true);
    expect(instance.lastFrame()?.includes("approve? [s/N]")).toBe(false);
  } finally {
    instance.unmount();
  }
});

test("pergunta de aprovação de edit abre o overlay de diff com tab e a resposta segue depois (#64 D2)", async () => {
  const bridge = createApprovalBridge();
  const instance = render(<TuiApp session={new FakeSession()} cwd="/tmp/astro" approvals={bridge} />);
  try {
    const decision = bridge.approveTool({
      name: "edit", action: "edit", mode: "ask",
      diff: { path: "src/a.ts", content: "@@ -1 +1 @@\n-old\n+new\n" },
    });
    await waitFor(() => frameHas(instance, "tab shows") === true);
    instance.stdin.write("\t");
    await waitFor(() => instance.lastFrame()?.includes("diff · src/a.ts") === true);
    expect(instance.lastFrame()).toContain("-old");
    expect(instance.lastFrame()).toContain("+new");
    instance.stdin.write("\u001b"); // esc volta para a pergunta
    await waitFor(() => {
      const frame = instance.lastFrame() ?? "";
      return frameHas(instance, "tab shows") && !frame.includes("diff · src/a.ts");
    });
    instance.stdin.write("s");
    instance.stdin.write("\r");
    expect(await decision).toBe("once");
    await waitFor(() => frameHas(instance, "tab shows") === false);
  } finally {
    instance.unmount();
  }
});

test("pergunta nova sem diff entra na fila FIFO e fecha o overlay ao virar a cabeça (#64 D2, #770)", async () => {
  const bridge = createApprovalBridge();
  const instance = render(<TuiApp session={new FakeSession()} cwd="/tmp/astro" approvals={bridge} />);
  try {
    // primeira pergunta com diff abre o overlay via tab
    const first = bridge.approveTool({
      name: "edit", action: "edit", mode: "ask",
      diff: { path: "src/a.ts", content: "@@ -1 +1 @@\n-old\n+new\n" },
    });
    await waitFor(() => frameHas(instance, "tab shows") === true);
    instance.stdin.write("\t");
    await waitFor(() => instance.lastFrame()?.includes("diff · src/a.ts") === true);
    // a segunda pergunta entra na fila: a cabeça continua a primeira (overlay do diff continua aberto)
    const second = bridge.askText("confiar nesta pasta?");
    await waitFor(() => instance.lastFrame()?.includes("diff · src/a.ts") === true);
    expect(instance.lastFrame()).not.toContain("confiar nesta pasta?");
    // esc fecha o overlay e volta para a pergunta da cabeça
    instance.stdin.write("\u001b");
    await waitFor(() => {
      const frame = instance.lastFrame() ?? "";
      return frameHas(instance, "tab shows") && !frame.includes("diff · src/a.ts");
    });
    // responder a cabeça revela a segunda, sem diff: o overlay não reabre
    instance.stdin.write("s");
    instance.stdin.write("\r");
    expect(await first).toBe("once");
    await waitFor(() => {
      const frame = instance.lastFrame() ?? "";
      return frame.includes("confiar nesta pasta?") && !frame.includes("diff · src/a.ts");
    });
    instance.stdin.write("s");
    instance.stdin.write("\r");
    expect(await second).toBe("s");
    // entrada volta a funcionar (teclas não são mais engolidas pelo overlay)
    instance.stdin.write("oi");
    instance.stdin.write("\r");
    await waitFor(() => instance.lastFrame()?.includes("eco:oi") === true);
  } finally {
    instance.unmount();
  }
});

test("/exit grava a sessão sanitizada antes de fechar", async () => {
  const dir = mkdtempSync(join(tmpdir(), "astro-tui-exit-"));
  const sessionApi = new SessionApi(join(dir, ".astro"));
  let exits = 0;
  const instance = render(
    <TuiApp session={new FakeSession()} cwd={dir} sessionApi={sessionApi} onExit={() => { exits++; }} />,
  );
  try {
    instance.stdin.write("/exit");
    instance.stdin.write("\r");
    await waitFor(() => exits === 1);
    expect(sessionApi.list()).toHaveLength(1);
    expect(existsSync(join(dir, ".astro", "sessions"))).toBe(false); // sem dual-write JSON (#366)
  } finally {
    instance.unmount();
  }
}, 20_000);

test("segundo ctrl+c força a saída mesmo com o provider travado", async () => {
  class Stuck extends FakeSession {
    override send(): Promise<TurnResult> {
      return new Promise(() => {});
    }
  }
  let exits = 0;
  const instance = render(<TuiApp session={new Stuck()} cwd="/tmp/astro" onExit={() => { exits++; }} />);
  try {
    instance.stdin.write("trava");
    instance.stdin.write("\r");
    await waitFor(() => instance.lastFrame()?.includes("▸ responding") === true || instance.lastFrame()?.includes("▸ thinking") === true);
    instance.stdin.write("\u0003");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(exits).toBe(0);
    instance.stdin.write("\u0003");
    await waitFor(() => exits === 1);
  } finally {
    instance.unmount();
  }
});
test("/sessions abre o painel e /resume por id retoma a sessão vista (#64)", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-resume-"));
  const store = new SessionStore(join(cwd, ".astro", "sessions"));
  store.write({
    id: "xyz", startedAt: "2026-10-02T10:00:00.000Z", model: "p/m1",
    messages: [{ role: "user", content: "guardado" }], turns: 2, tokensIn: 20, tokensOut: 10, costUsd: 0.002,
  });
  const sessionApi = new SessionApi(join(cwd, ".astro"));
  const session = new FakeSession();
  const instance = render(<TuiApp session={session} cwd={cwd} sessionApi={sessionApi} />);
  try {
    instance.stdin.write("/sessions");
    instance.stdin.write("\r");
    await waitFor(() => instance.lastFrame()?.includes("xyz") === true);
    await new Promise((resolve) => setTimeout(resolve, 50)); // assenta os hooks do modal
    instance.stdin.write("\u001b"); // esc fecha o painel
    await waitFor(() => (instance.lastFrame() ?? "").includes("Sessions") === false);
    await new Promise((resolve) => setTimeout(resolve, 50)); // assenta o handler do painel principal

    instance.stdin.write("/resume xyz");
    instance.stdin.write("\r");
    await waitFor(() => instance.lastFrame()?.includes("session resumed: xyz") === true);
    expect(session.resumed).toEqual(["xyz"]);
    const config = JSON.parse(readFileSync(globalTuiConfigPath(), "utf8")) as { lastModel?: string; lastProvider?: string };
    expect(config.lastModel).toBe("p/m1");
    expect(config.lastProvider).toBe("p");

    instance.stdin.write("/session");
    instance.stdin.write("\r");
    await waitFor(() => instance.lastFrame()?.includes("resumed from xyz") === true);
  } finally {
    instance.unmount();
    sessionApi.close();
  }
}, 20_000);
test("Tab completa comando e @arquivo no painel", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-complete-"));
  writeFileSync(join(cwd, "notas.md"), "# notas", "utf8");
  const session = new FakeSession();
  const instance = render(<TuiApp session={session} cwd={cwd} />);
  try {
    instance.stdin.write("/re");
    await waitFor(() => instance.lastFrame()?.includes("/resume") === true);
    instance.stdin.write("\t");
    instance.stdin.write("\r");
    await waitFor(() => instance.lastFrame()?.includes("no persistence configured") === true);

    instance.stdin.write("leia @not");
    await waitFor(() => instance.lastFrame()?.includes("@notas.md") === true);
    instance.stdin.write("\t");
    await waitFor(() => instance.lastFrame()?.includes("leia @notas.md") === true);
    instance.stdin.write("\r");
    await waitFor(() => session.sent.includes("leia @notas.md") === true);
  } finally {
    instance.unmount();
  }
});

test("reindexa ao digitar @ e vê arquivo criado depois do mount", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-reindex-"));
  const instance = render(<TuiApp session={new FakeSession()} cwd={cwd} />);
  try {
    writeFileSync(join(cwd, "novo.md"), "x", "utf8");
    instance.stdin.write("leia @nov");
    await waitFor(() => instance.lastFrame()?.includes("@novo.md") === true);
  } finally {
    instance.unmount();
  }
});

test("!cmd roda pelo shell runner e não vira turno", async () => {
  const calls: string[] = [];
  const shell = {
    enabled: true,
    run: async (command: string) => {
      calls.push(command);
      return command === "falha"
        ? { output: "erro do shell", isError: true }
        : { output: `saida:${command}`, isError: false };
    },
  };
  const session = new FakeSession();
  const instance = render(<TuiApp session={session} cwd="/tmp/astro" shell={shell} />);
  try {
    instance.stdin.write("!echo oi");
    instance.stdin.write("\r");
    await waitFor(() => instance.lastFrame()?.includes("saida:echo oi") === true);
    expect(calls).toEqual(["echo oi"]);
    expect(session.sent).toEqual([]);

    instance.stdin.write("!falha");
    instance.stdin.write("\r");
    await waitFor(() => instance.lastFrame()?.includes("erro do shell") === true);
  } finally {
    instance.unmount();
  }
});

test("ctrl+x c limpa o contexto e ctrl+x t alterna o tema persistido", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-keys-"));
  const session = new FakeSession();
  const instance = render(<TuiApp session={session} cwd={cwd} />);
  try {
    instance.stdin.write("\u0018");
    instance.stdin.write("c");
    await waitFor(() => instance.lastFrame()?.includes("context cleared") === true);
    expect(session.cleared).toBe(1);

    instance.stdin.write("\u0018");
    instance.stdin.write("t");
    await waitFor(() => instance.lastFrame()?.includes("theme: light") === true);
    const config = JSON.parse(readFileSync(projectTuiConfigPath(cwd), "utf8")) as { theme?: string };
    expect(config.theme).toBe("light");
  } finally {
    instance.unmount();
  }
});

test("/model persiste o último modelo e provider no tui.json global (#1027)", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-model-"));
  const instance = render(<TuiApp session={new FakeSession()} cwd={cwd} />);
  try {
    instance.stdin.write("/model p/m2");
    instance.stdin.write("\r");
    await waitFor(() => instance.lastFrame()?.includes("model: p/m2") === true);
    const config = JSON.parse(readFileSync(globalTuiConfigPath(), "utf8")) as { lastModel?: string; lastProvider?: string };
    expect(config.lastModel).toBe("p/m2");
    expect(config.lastProvider).toBe("p");
  } finally {
    instance.unmount();
  }
});

test("mostra deltas e substitui pela resposta final", async () => {
  // The live answer arrives on the turn-event channel (#729), never on `onToken`.
  class Streamer extends FakeSession {
    override async send(
      prompt: string,
      signal?: AbortSignal,
      _onToken?: (text: string) => void,
      _attachments?: Parameters<ChatSession["send"]>[3],
      turn?: SendTurnOptions,
    ): Promise<TurnResult> {
      const at = new Date().toISOString();
      turn?.observer?.({ kind: "answer.delta", turnId: "t", text: "par", at });
      await new Promise((resolve) => setTimeout(resolve, 40));
      turn?.observer?.({ kind: "answer.delta", turnId: "t", text: "cial", at });
      await new Promise((resolve) => setTimeout(resolve, 60));
      return super.send(prompt, signal);
    }
  }
  const instance = render(<TuiApp session={new Streamer()} cwd="/tmp/astro" />);
  try {
    instance.stdin.write("olá");
    instance.stdin.write("\r");
    await waitFor(() => instance.lastFrame()?.includes("parcial") === true);
    await waitFor(() => instance.lastFrame()?.includes("eco:olá") === true);
    expect(instance.lastFrame()).not.toContain("parcial");
  } finally {
    instance.unmount();
  }
});

test("streaming com throttle longo: leading edge imediata e resto bufferizado na janela (#64)", async () => {
  class FastStreamer extends FakeSession {
    override async send(
      prompt: string,
      signal?: AbortSignal,
      _onToken?: (text: string) => void,
      _attachments?: Parameters<ChatSession["send"]>[3],
      turn?: SendTurnOptions,
    ): Promise<TurnResult> {
      turn?.observer?.({ kind: "answer.delta", turnId: "t", text: "alpha", at: new Date().toISOString() });
      await new Promise((resolve) => setTimeout(resolve, 100));
      turn?.observer?.({ kind: "answer.delta", turnId: "t", text: "beta", at: new Date().toISOString() });
      await new Promise((resolve) => setTimeout(resolve, 100));
      return super.send(prompt, signal);
    }
  }
  const instance = render(<TuiApp session={new FastStreamer()} cwd="/tmp/astro" streamThrottleMs={1000} />);
  try {
    instance.stdin.write("olá");
    instance.stdin.write("\r");
    await waitFor(() => instance.lastFrame()?.includes("alpha") === true);
    // dentro da janela de 1000ms o resto fica bufferizado (não renderiza "alphabeta")
    expect(instance.lastFrame()).not.toContain("alphabeta");
    await waitFor(() => instance.lastFrame()?.includes("eco:olá") === true);
    expect(instance.lastFrame()).not.toContain("alphabeta");
  } finally {
    instance.unmount();
  }
});

test("long history is virtualized with an earlier-messages marker (#64)", async () => {
  const instance = render(<TuiApp session={new FakeSession()} cwd="/tmp/astro" historyLimit={3} />);
  try {
    for (const msg of ["m1", "m2", "m3"]) {
      instance.stdin.write(msg);
      instance.stdin.write("\r");
      await waitFor(() => instance.lastFrame()?.includes(`eco:${msg}`) === true);
    }
    // 1 boas-vindas + 3 turnos · (user/assistant) = 7 entradas; janela = 3 → 4 ocultas
    await waitFor(() => frameHas(instance, "4 earlier messages"));
    expect(frameHas(instance, "eco:m3")).toBe(true);
  } finally {
    instance.unmount();
  }
});

test("/config abre a tela de configuração e trocar o modo atualiza o footer (#273)", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-config-"));
  class ConfigSession extends FakeSession {
    mode: PermissionMode = "ask";
    readonly saved: PermissionMode[] = [];
    permissionMode(): PermissionMode {
      return this.mode;
    }
    configSummary(): ConfigSummary {
      return {
        configPath: join(cwd, "astro.config.json"),
        maxSteps: 12,
        permissionMode: this.mode,
        approvalTimeoutMs: "300000 (default)",
        costs: [{ ref: "p/m1", inputPerM: 1, outputPerM: 2 }],
        budget: "sem budget",
        knobs: [{ key: "run.maxRoundsPerTurn", value: "12" }, { key: "permissions.mode", value: this.mode }],
      };
    }
    savePermissionMode(mode: PermissionMode): PermissionMode {
      this.saved.push(mode);
      this.mode = mode;
      return this.mode;
    }
  }
  const session = new ConfigSession();
  const instance = render(<TuiApp session={session} cwd={cwd} />);
  try {
    await waitFor(() => frameHas(instance, "ask"), "footer frame", 15_000, () => lastFrameOf(instance));
    instance.stdin.write("/config");
    instance.stdin.write("\r");
    await waitFor(() => instance.lastFrame()?.includes("Configuration") === true);
    // a tela nova é montada por update: o useEffect que assina o input roda depois do
    // frame — assentamos antes da primeira tecla para não perdê-la
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(instance.lastFrame()).toContain("run.maxRoundsPerTurn: 12");
    expect(instance.lastFrame()).toContain("permissions.mode: ask");
    instance.stdin.write("m"); // abre o seletor de modo dentro da tela
    await waitFor(() => instance.lastFrame()?.includes("↑/↓") === true);
    instance.stdin.write("\u001b[A"); // ask -> allow-edits
    await waitFor(() => instance.lastFrame()?.includes("→ allow-edits") === true);
    instance.stdin.write("\r"); // aplica
    await waitFor(() => session.saved.length === 1);
    expect(session.saved).toEqual(["allow-edits"]);
    await waitFor(() => instance.lastFrame()?.includes("permissions.mode: allow-edits") === true);
    instance.stdin.write("\u001b"); // esc fecha a tela
    await waitFor(() => (instance.lastFrame() ?? "").includes("Configuration") === false);
    await waitFor(() => frameHas(instance, "allow-edits")); // footer reflete o modo novo
  } finally {
    instance.unmount();
  }
}, 20_000);

test("/mode sem arg abre o picker de modo direto na tela de configuração (#1003)", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-mode-"));
  class ModePickerSession extends FakeSession {
    mode: PermissionMode = "ask";
    readonly saved: PermissionMode[] = [];
    permissionMode(): PermissionMode {
      return this.mode;
    }
    configSummary(): ConfigSummary {
      return {
        configPath: join(cwd, "astro.config.json"),
        maxSteps: 12,
        permissionMode: this.mode,
        approvalTimeoutMs: "300000 (default)",
        costs: [],
        budget: "sem budget",
        knobs: [{ key: "permissions.mode", value: this.mode }],
      };
    }
    savePermissionMode(mode: PermissionMode): PermissionMode {
      this.saved.push(mode);
      this.mode = mode;
      return this.mode;
    }
  }
  const session = new ModePickerSession();
  const instance = render(<TuiApp session={session} cwd={cwd} />);
  try {
    await waitFor(() => frameHas(instance, "ask"), "footer frame", 15_000, () => lastFrameOf(instance));
    instance.stdin.write("/mode");
    instance.stdin.write("\r");
    // RED #1003: /mode nu abre o seletor (view "pick") em vez de só listar os modos
    await waitFor(() => instance.lastFrame()?.includes("↑/↓: choose · enter: apply") === true);
    expect(instance.lastFrame()).toContain("permissions.mode:");
    // o useEffect que assina o input roda depois do frame — assenta antes da 1ª tecla
    await new Promise((resolve) => setTimeout(resolve, 50));
    instance.stdin.write("\u001b[A"); // ask -> allow-edits
    await waitFor(() => instance.lastFrame()?.includes("→ allow-edits") === true);
    instance.stdin.write("\r"); // aplica
    await waitFor(() => session.saved.length === 1);
    expect(session.saved).toEqual(["allow-edits"]);
    instance.stdin.write("\u001b"); // esc fecha a tela
    await waitFor(() => (instance.lastFrame() ?? "").includes("Configuration") === false);
    await waitFor(() => frameHas(instance, "allow-edits")); // footer reflete o modo novo
  } finally {
    instance.unmount();
  }
}, 20_000);

class TrustScreenSession extends FakeSession {
  constructor(readonly store: TrustedFolders) {
    super();
  }
  permissionMode(): PermissionMode {
    return "ask";
  }
  configSummary(): ConfigSummary {
    return {
      configPath: "/tmp/astro.config.json",
      maxSteps: 12,
      permissionMode: "ask",
      approvalTimeoutMs: "300000 (default)",
      costs: [],
      budget: "sem budget",
      knobs: [{ key: "run.maxRoundsPerTurn", value: "12" }, { key: "permissions.mode", value: "ask" }],
    };
  }
  trustedFolders(): string[] {
    return this.store.list();
  }
  revokeTrustedFolder(dir: string): boolean {
    return this.store.revoke(dir);
  }
}

test("/config revoga trust com store real, preserva o resto do state e esc não grava (#267)", async () => {
  const home = mkdtempSync(join(tmpdir(), "astro-tui-trust-"));
  const path = join(home, "state.json");
  const first = canonicalFolder(mkdtempSync(join(tmpdir(), "astro-trust-first-")));
  const second = canonicalFolder(mkdtempSync(join(tmpdir(), "astro-trust-second-")));
  writeFileSync(path, JSON.stringify({
    version: 1,
    trust: { folders: [first, second] },
    migrations: { providers: true, trust: true },
  }));
  const session = new TrustScreenSession(new TrustedFolders(path));
  const instance = render(<TuiApp session={session} cwd={first} />);
  try {
    await waitFor(() => frameHas(instance, "ask"));
    instance.stdin.write("/config");
    instance.stdin.write("\r");
    await waitFor(() => instance.lastFrame()?.includes("Configuration") === true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    instance.stdin.write("r");
    await waitFor(() => instance.lastFrame()?.includes("trusted folder to revoke") === true);
    instance.stdin.write("\r"); // pede confirmação da primeira
    await waitFor(() => instance.lastFrame()?.includes("revoke trust for") === true);
    instance.stdin.write("c");
    await waitFor(() => !new TrustedFolders(path).list().includes(first));
    const state = JSON.parse(readFileSync(path, "utf8")) as {
      trust: { folders: string[] };
      migrations: { providers: boolean; trust: boolean };
    };
    expect(state.trust.folders).toEqual([second]);
    expect(state.migrations).toEqual({ providers: true, trust: true });
    instance.stdin.write("\u001b"); // fecha a config: a linha de info aparece no histórico
    await waitFor(() => (instance.lastFrame() ?? "").includes("Configuration") === false);
    await waitFor(() => frameHas(instance, "trust revoked:"));
    expect(frameHas(instance, basename(first))).toBe(true);
    // reabre e cancela a revogação da pasta restante: nada é gravado
    instance.stdin.write("/config");
    instance.stdin.write("\r");
    await waitFor(() => instance.lastFrame()?.includes("Configuration") === true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    instance.stdin.write("r");
    await waitFor(() => instance.lastFrame()?.includes("trusted folder to revoke") === true);
    instance.stdin.write("\r");
    await waitFor(() => instance.lastFrame()?.includes("revoke trust for") === true);
    instance.stdin.write("\u001b"); // cancela a confirmação sem revogar
    await waitFor(() => instance.lastFrame()?.includes("trusted folders:") === true);
    expect(new TrustedFolders(path).list()).toEqual([second]);
  } finally {
    instance.unmount();
  }
});

test("/config sem configSummary na sessão mostra erro e não abre tela (#273)", async () => {
  const session = new FakeSession();
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-config-"));
  const instance = render(<TuiApp session={session} cwd={cwd} />);
  try {
    instance.stdin.write("/config");
    instance.stdin.write("\r");
    await waitFor(() => instance.lastFrame()?.includes("configuration screen unavailable") === true);
  } finally {
    instance.unmount();
  }
}, 20_000);

class BudgetSession extends FakeSession {
  budgetStatus(): BudgetStatus {
    return {
      scope: "day", limitUsd: 5, spentUsd: 1, ratio: 0.2, warnAt: 0.8,
      warning: false, exhausted: false, ceilingHit: false,
      remainingUsd: 4, reservedUsd: 0, estimate: "US$ 1.000000",
    };
  }
}

test("footer mostra segmento de budget quando a sessão expõe budgetStatus (#63)", async () => {
  const session = new BudgetSession();
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-budget-"));
  const instance = render(<TuiApp session={session} cwd={cwd} />);
  try {
    await waitFor(() => frameHas(instance, "budget: 20% · US$ 1.000000/US$ 5.000000"), "budget segment", 15_000, () => lastFrameOf(instance));
  } finally {
    instance.unmount();
  }
}, 20_000);

test("footer sem budgetStatus não mostra segmento de budget (#63)", async () => {
  const session = new FakeSession();
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-nobudget-"));
  const instance = render(<TuiApp session={session} cwd={cwd} />);
  try {
    await waitFor(() => frameHas(instance, "enter sends"), "footer frame", 15_000, () => lastFrameOf(instance));
    expect(frameHas(instance, "budget:")).toBe(false);
  } finally {
    instance.unmount();
  }
}, 20_000);

test("/usage in the TUI prints session usage and budget in the panel (#63)", async () => {
  const session = new BudgetSession();
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-usage-"));
  const instance = render(<TuiApp session={session} cwd={cwd} />);
  try {
    await waitFor(() => frameHas(instance, "enter sends"), "footer frame", 15_000, () => lastFrameOf(instance));
    instance.stdin.write("/usage");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "session usage:"), "footer frame", 15_000, () => lastFrameOf(instance));
    const frame = (instance.lastFrame() ?? "").replace(/\s+/g, " ");
    expect(frame).toContain("session usage: in 0 / out 0 tokens · cost US$ 0.001000");
    expect(frame).toContain("budget day: spend US$ 1.000000 / limit US$ 5.000000 (20%) · remaining US$ 4.000000 · warning at 80%");
  } finally {
    instance.unmount();
  }
}, 20_000);

test("editor multi-linha: linefeed (\n) quebra linha, enter (\r) envia o texto inteiro (#63)", async () => {
  const session = new FakeSession();
  const instance = render(<TuiApp session={session} cwd="/tmp/astro" />);
  try {
    await waitFor(() => frameHas(instance, "enter sends"), "footer frame", 15_000, () => lastFrameOf(instance));
    // #913: without a negotiated kitty protocol the hint advertises ctrl+j, not shift+enter
    expect(frameHas(instance, "ctrl+j new line")).toBe(true);
    instance.stdin.write("linha1");
    instance.stdin.write("\n"); // shift+enter em terminal legado
    instance.stdin.write("linha2");
    // as duas linhas aparecem no editor e nada foi enviado ainda
    await waitFor(() => {
      const frame = instance.lastFrame() ?? "";
      return frame.includes("linha1") && frame.includes("linha2");
    });
    expect(session.sent).toEqual([]);
    instance.stdin.write("\r");
    await waitFor(() => session.sent.length === 1);
    expect(session.sent).toEqual(["linha1\nlinha2"]);
    await waitFor(() => frameHas(instance, "eco:linha1"), "footer frame", 15_000, () => lastFrameOf(instance));
  } finally {
    instance.unmount();
  }
}, 20_000);

test("editor multi-linha: shift+enter via protocolo kitty (CSI 13;2u) quebra linha (#63)", async () => {
  const session = new FakeSession();
  const instance = render(<TuiApp session={session} cwd="/tmp/astro" />);
  try {
    await waitFor(() => frameHas(instance, "enter sends"));
    instance.stdin.write("a");
    instance.stdin.write("\u001b[13;2u"); // shift+enter (kitty)
    instance.stdin.write("b");
    await new Promise((resolve) => setTimeout(resolve, 50)); // assenta o frame antes do enter
    expect(session.sent).toEqual([]);
    instance.stdin.write("\r");
    await waitFor(() => session.sent.length === 1);
    expect(session.sent).toEqual(["a\nb"]);
  } finally {
    instance.unmount();
  }
});

test("texto multi-linha que começa com / vai como prompt, não como comando (#63)", async () => {
  const session = new FakeSession();
  const instance = render(<TuiApp session={session} cwd="/tmp/astro" />);
  try {
    await waitFor(() => frameHas(instance, "enter sends"));
    instance.stdin.write("/usage");
    instance.stdin.write("\n");
    instance.stdin.write("pergunta");
    instance.stdin.write("\r");
    await waitFor(() => session.sent.length === 1);
    // parseCommand quebraria em \n e rodaria /usage descartando "pergunta";
    // multi-linha é sempre prompt, nada é descartado silenciosamente
    expect(session.sent).toEqual(["/usage\npergunta"]);
  } finally {
    instance.unmount();
  }
});

test("erro aparece uma vez no histórico, com próximo passo e sem toast (#480)", async () => {
  const session = new FakeSession();
  session.failNext = true;
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-toast-"));
  const instance = render(<TuiApp session={session} cwd={cwd} toastTtlMs={50} />);
  try {
    await waitFor(() => frameHas(instance, "enter sends"));
    instance.stdin.write("oi");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "error: boom"));
    // sem toast duplicando a linha de erro
    expect(frameHas(instance, "✖ error: boom")).toBe(false);
    // não bloqueia: a próxima entrada continua funcionando
    instance.stdin.write("depois");
    instance.stdin.write("\r");
    await waitFor(() => session.sent.length === 2);
    expect(session.sent).toEqual(["oi", "depois"]);
    expect(frameHas(instance, "error: boom")).toBe(true);
  } finally {
    instance.unmount();
  }
});

test("completed turn does not toast and the footer does not repeat counters (#480, #594)", async () => {
  const session = new FakeSession();
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-toast-ok-"));
  const instance = render(<TuiApp session={session} cwd={cwd} />);
  try {
    await waitFor(() => frameHas(instance, "enter sends"), "footer frame", 15_000, () => lastFrameOf(instance));
    instance.stdin.write("oi");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "eco:oi"), "footer frame", 15_000, () => lastFrameOf(instance));
    expect(frameHas(instance, "turn completed")).toBe(false);
    expect(frameHas(instance, "turn(s)")).toBe(false);
    expect(frameHas(instance, "tokens")).toBe(false);
    // F12: tokens left the footer; the cost stays as evidence the status refreshed.
    expect(frameHas(instance, "US$")).toBe(true);
  } finally {
    instance.unmount();
  }
}, 20_000);

class WarningBudgetSession extends FakeSession {
  warned = false;
  budgetStatus(): BudgetStatus {
    return {
      scope: "day", limitUsd: 5, spentUsd: 4.5, ratio: 0.9, warnAt: 0.8,
      warning: this.warned, exhausted: false, ceilingHit: false,
      remainingUsd: 0.5, reservedUsd: 0, estimate: "US$ 4.500000",
    };
  }
  async send(prompt: string): Promise<TurnResult> {
    const result = await super.send(prompt);
    this.warned = true; // o turno empurra o gasto para a faixa de aviso
    return result;
  }
}

test("toast de custo alto aparece quando o budget entra em aviso (#64)", async () => {
  const session = new WarningBudgetSession();
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-toast-cost-"));
  const instance = render(<TuiApp session={session} cwd={cwd} />);
  try {
    await waitFor(() => frameHas(instance, "enter sends"), "footer frame", 15_000, () => lastFrameOf(instance));
    expect(frameHas(instance, "⚠ high cost")).toBe(false);
    instance.stdin.write("oi");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "⚠ high cost · budget: 90% · US$ 4.500000/US$ 5.000000"), "footer frame", 15_000, () => lastFrameOf(instance));
  } finally {
    instance.unmount();
  }
}, 20_000);

class WarningQuotaSession extends FakeSession {
  warned = false;
  quotaStatus(): QuotaStatus {
    return {
      quotaDomain: "d", warnAt: 0.8, warning: this.warned, exhausted: false,
      dailyTokens: { used: this.warned ? 90 : 10, limit: 100, ratio: this.warned ? 0.9 : 0.1, known: true },
    };
  }
  async send(prompt: string): Promise<TurnResult> {
    const result = await super.send(prompt);
    this.warned = true; // o turno empurra o domínio para a faixa de aviso
    return result;
  }
}

test("quota toast appears when the domain enters the warning band (#64)", async () => {
  const session = new WarningQuotaSession();
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-toast-quota-"));
  const instance = render(<TuiApp session={session} cwd={cwd} />);
  try {
    await waitFor(() => frameHas(instance, "enter sends"));
    expect(frameHas(instance, "⚠ quota")).toBe(false);
    instance.stdin.write("oi");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "⚠ quota d: 90% of daily tokens (90/100)"));
  } finally {
    instance.unmount();
  }
});

test("/theme contrast troca o tema ao vivo e persiste no estado do projeto (#64)", async () => {
  const session = new FakeSession();
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-theme-cmd-"));
  const instance = render(<TuiApp session={session} cwd={cwd} />);
  try {
    await waitFor(() => frameHas(instance, "enter sends"));
    instance.stdin.write("/theme contrast");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "theme: contrast"));
    const saved = JSON.parse(readFileSync(projectTuiConfigPath(cwd), "utf8")) as { theme: string };
    expect(saved.theme).toBe("contrast");
    // sem arg lista os três com o ativo marcado
    instance.stdin.write("/theme");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "active: contrast"));
  } finally {
    instance.unmount();
  }
});

test("/sessions abre o picker: r renomeia e enter retoma a sessão (#64)", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-picker-"));
  const store = new SessionStore(join(cwd, ".astro", "sessions"));
  store.write({
    id: "abc", startedAt: "2026-10-01T10:00:00.000Z", model: "p/m1",
    messages: [{ role: "user", content: "velho" }], turns: 1, tokensIn: 10, tokensOut: 5, costUsd: 0.001,
  });
  const sessionApi = new SessionApi(join(cwd, ".astro"));
  const session = new FakeSession();
  const instance = render(<TuiApp session={session} cwd={cwd} sessionApi={sessionApi} />);
  try {
    await waitFor(() => frameHas(instance, "enter sends"), "footer frame", 15_000, () => lastFrameOf(instance));
    instance.stdin.write("/sessions");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "Sessions"), "footer frame", 15_000, () => lastFrameOf(instance));
    await new Promise((resolve) => setTimeout(resolve, 50)); // assenta os hooks do modal
    instance.stdin.write("r");
    await waitFor(() => frameHas(instance, "name: _"), "footer frame", 15_000, () => lastFrameOf(instance));
    instance.stdin.write("nova");
    instance.stdin.write("\r");
    await waitFor(() => sessionApi.list()[0]?.name === "nova");
    expect(store.list()[0]?.name).toBeUndefined(); // o store JSON não é modificado (#366)
    await waitFor(() => frameHas(instance, "nova (abc)"), "footer frame", 15_000, () => lastFrameOf(instance));
    instance.stdin.write("\u001b"); // fecha o picker
    await waitFor(() => frameHas(instance, "Sessions") === false);
    await new Promise((resolve) => setTimeout(resolve, 50));
    instance.stdin.write("oi");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "eco:oi"), "footer frame", 15_000, () => lastFrameOf(instance));
    expect(store.list().find((item) => item.id === "abc")?.name).toBeUndefined();
    expect(sessionApi.list().find((item) => item.id === "abc")?.name).toBe("nova");
  } finally {
    instance.unmount();
    sessionApi.close();
  }
  const reopened = new SessionApi(join(cwd, ".astro"));
  try {
    expect(reopened.list().find((item) => item.id === "abc")?.name).toBe("nova");
  } finally {
    reopened.close();
  }
}, 20_000);

test("/sessions renomeia a sessão atual e o auto-save preserva o nome (#428)", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-current-rename-"));
  const sessionApi = new SessionApi(join(cwd, ".astro"));
  const session = new FakeSession();
  const instance = render(<TuiApp session={session} cwd={cwd} sessionApi={sessionApi} />);
  try {
    await waitFor(() => frameHas(instance, "enter sends"), "footer frame", 15_000, () => lastFrameOf(instance));
    instance.stdin.write("oi");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "eco:oi"), "footer frame", 15_000, () => lastFrameOf(instance));
    await waitFor(() => sessionApi.list().some((item) => item.id === "s1"));

    instance.stdin.write("/sessions");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "Sessions"), "footer frame", 15_000, () => lastFrameOf(instance));
    await new Promise((resolve) => setTimeout(resolve, 50));
    instance.stdin.write("r");
    await waitFor(() => frameHas(instance, "name: _"), "footer frame", 15_000, () => lastFrameOf(instance));
    instance.stdin.write("nova");
    instance.stdin.write("\r");
    await waitFor(() => sessionApi.list().find((item) => item.id === "s1")?.name === "nova");

    instance.stdin.write("\u001b"); // fecha o picker
    await waitFor(() => frameHas(instance, "Sessions") === false);
    await new Promise((resolve) => setTimeout(resolve, 50));
    instance.stdin.write("segundo");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "eco:segundo"), "footer frame", 15_000, () => lastFrameOf(instance));

    expect(sessionApi.load("s1").name).toBe("nova");
    expect(existsSync(join(cwd, ".astro", "sessions"))).toBe(false);
  } finally {
    instance.unmount();
    sessionApi.close();
  }
}, 20_000);

test("/sessions: d exclui a sessão selecionada e recusa a atual (#366)", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-delete-"));
  const store = new SessionStore(join(cwd, ".astro", "sessions"));
  store.write({
    id: "abc", startedAt: "2026-10-01T10:00:00.000Z", model: "p/m1",
    messages: [{ role: "user", content: "velho" }], turns: 1, tokensIn: 10, tokensOut: 5, costUsd: 0.001,
  });
  const sessionApi = new SessionApi(join(cwd, ".astro"));
  const session = new FakeSession();
  const instance = render(<TuiApp session={session} cwd={cwd} sessionApi={sessionApi} />);
  try {
    await waitFor(() => frameHas(instance, "enter sends"), "footer frame", 15_000, () => lastFrameOf(instance));
    instance.stdin.write("oi");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "eco:oi"), "footer frame", 15_000, () => lastFrameOf(instance));
    await waitFor(() => sessionApi.list().some((item) => item.id === "s1"));

    instance.stdin.write("/sessions");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "Sessions"), "footer frame", 15_000, () => lastFrameOf(instance));
    await new Promise((resolve) => setTimeout(resolve, 50)); // assenta os hooks do modal

    // a primeira linha é a sessão atual (s1): exclusão recusada
    instance.stdin.write("d");
    await waitFor(() => frameHas(instance, "delete s1? (y/n)"), "footer frame", 15_000, () => lastFrameOf(instance));
    instance.stdin.write("s");
    await waitFor(() => frameHas(instance, "cannot delete the current session"), "footer frame", 15_000, () => lastFrameOf(instance));
    expect(sessionApi.list().some((item) => item.id === "s1")).toBe(true);

    instance.stdin.write("\u001b[B"); // seleciona abc
    instance.stdin.write("d");
    await waitFor(() => frameHas(instance, "delete abc? (y/n)"), "footer frame", 15_000, () => lastFrameOf(instance));
    instance.stdin.write("s");
    await waitFor(() => !sessionApi.list().some((item) => item.id === "abc"));
    expect(store.list()).toEqual([]); // a cópia JSON legada foi purgada (#428)
    await waitFor(() => frameHas(instance, "Sessions") && !frameHas(instance, "abc"), "footer frame", 15_000, () => lastFrameOf(instance));

    instance.stdin.write("\u001b"); // fecha o picker
    await waitFor(() => frameHas(instance, "Sessions") === false);
    await new Promise((resolve) => setTimeout(resolve, 50));
    instance.stdin.write("segundo");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "eco:segundo"), "footer frame", 15_000, () => lastFrameOf(instance));
    expect(sessionApi.load("s1").turns).toBe(2); // a sessão atual continua viva no auto-save
  } finally {
    instance.unmount();
    sessionApi.close();
  }
}, 20_000);

test("/sessions: recusa excluir a sessão retomada que segue viva (#366)", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-delete-resumed-"));
  const store = new SessionStore(join(cwd, ".astro", "sessions"));
  store.write({
    id: "abc", startedAt: "2026-10-01T10:00:00.000Z", model: "p/m1",
    messages: [{ role: "user", content: "velho" }], turns: 1, tokensIn: 10, tokensOut: 5, costUsd: 0.001,
  });
  const sessionApi = new SessionApi(join(cwd, ".astro"));
  const session = new FakeSession();
  const instance = render(<TuiApp session={session} cwd={cwd} sessionApi={sessionApi} />);
  try {
    await waitFor(() => frameHas(instance, "enter sends"), "footer frame", 15_000, () => lastFrameOf(instance));
    instance.stdin.write("/sessions");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "Sessions"), "footer frame", 15_000, () => lastFrameOf(instance));
    await new Promise((resolve) => setTimeout(resolve, 50));
    instance.stdin.write("\r"); // retoma abc
    await waitFor(() => session.resumed.length === 1);
    await waitFor(() => frameHas(instance, "Sessions") === false);

    instance.stdin.write("/sessions");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "Sessions"), "footer frame", 15_000, () => lastFrameOf(instance));
    await new Promise((resolve) => setTimeout(resolve, 50));
    instance.stdin.write("d");
    await waitFor(() => frameHas(instance, "delete abc? (y/n)"), "footer frame", 15_000, () => lastFrameOf(instance));
    instance.stdin.write("s");
    await waitFor(() => frameHas(instance, "cannot delete the resumed origin (the conversation continues from it)"), "footer frame", 15_000, () => lastFrameOf(instance));

    expect(sessionApi.list().map(({ id }) => id)).toContain("abc");
    expect(store.list().map(({ id }) => id)).toContain("abc");
  } finally {
    instance.unmount();
    sessionApi.close();
  }
}, 20_000);

test("80x24 e resize encolhem o picker sem quebrar o input (#64)", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-viewport-"));
  const store = new SessionStore(join(cwd, ".astro", "sessions"));
  for (let i = 0; i < 30; i++) {
    store.write({
      id: `v${i}`, startedAt: `2026-10-${String((i % 28) + 1).padStart(2, "0")}T10:00:00.000Z`, model: "p/m1",
      messages: [{ role: "user", content: "x" }], turns: 1, tokensIn: 1, tokensOut: 1, costUsd: null,
    });
  }
  const sessionApi = new SessionApi(join(cwd, ".astro"));
  const session = new FakeSession();
  const instance = render(<TuiApp session={session} cwd={cwd} sessionApi={sessionApi} />);
  try {
    await waitFor(() => frameHas(instance, "enter sends"));
    instance.stdin.write("/sessions");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "Sessions"));
    await new Promise((resolve) => setTimeout(resolve, 50)); // assenta os hooks do modal
    Object.defineProperty(instance.stdout, "columns", { get: () => 80, configurable: true });
    Object.defineProperty(instance.stdout, "rows", { get: () => 24, configurable: true });
    instance.stdout.emit("resize");
    await waitFor(() => frameHas(instance, "… 18 below")); // 24 - chrome 6 = 12 (cap)
    Object.defineProperty(instance.stdout, "columns", { get: () => 40, configurable: true });
    Object.defineProperty(instance.stdout, "rows", { get: () => 10, configurable: true });
    instance.stdout.emit("resize");
    await waitFor(() => frameHas(instance, "… 26 below")); // 10 - 6 = 4
    instance.stdin.write("\u001b"); // fecha o picker
    await waitFor(() => frameHas(instance, "Sessions") === false);
    await new Promise((resolve) => setTimeout(resolve, 50));
    instance.stdin.write("oi");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "eco:oi"));
  } finally { instance.unmount(); sessionApi.close(); }
});

test("picker: enter retoma a sessão selecionada pelo id (#64)", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-picker-enter-"));
  const store = new SessionStore(join(cwd, ".astro", "sessions"));
  const saved = { model: "p/m1", messages: [{ role: "user" as const, content: "x" }], turns: 1, tokensIn: 1, tokensOut: 1, costUsd: null };
  // id numérico: um resume por id o trataria como índice da lista
  store.write({ ...saved, id: "7", startedAt: "2026-10-01T10:00:00.000Z" });
  store.write({ ...saved, id: "abc", startedAt: "2026-10-03T10:00:00.000Z" });
  const sessionApi = new SessionApi(join(cwd, ".astro"));
  const session = new FakeSession();
  const instance = render(<TuiApp session={session} cwd={cwd} sessionApi={sessionApi} />);
  try {
    await waitFor(() => frameHas(instance, "enter sends"), "footer frame", 15_000, () => lastFrameOf(instance));
    instance.stdin.write("/sessions");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "Sessions"), "footer frame", 15_000, () => lastFrameOf(instance));
    await new Promise((resolve) => setTimeout(resolve, 50));
    instance.stdin.write("\u001b[B"); // segunda linha: id "7"
    instance.stdin.write("\r");
    await waitFor(() => session.resumed.length === 1);
    expect(session.resumed[0]).toBe("7");
    await waitFor(() => frameHas(instance, "session resumed: 7"), "footer frame", 15_000, () => lastFrameOf(instance));
    const resumed = JSON.parse(readFileSync(globalTuiConfigPath(), "utf8")) as { lastModel?: string; lastProvider?: string };
    expect(resumed.lastModel).toBe("p/m1");
    expect(resumed.lastProvider).toBe("p");
    expect(frameHas(instance, "Sessions")).toBe(false);
  } finally { instance.unmount(); sessionApi.close(); }
}, 20_000);




test("footer shows neither zero nor cost n/a before the first turn (#480)", async () => {
  const instance = render(<TuiApp session={new FakeSession()} cwd="/tmp/astro" branch="main" />);
  try {
    await waitFor(() => frameHas(instance, "enter sends"), "footer frame", 15_000, () => lastFrameOf(instance));
    const frame = instance.lastFrame() ?? "";
    const footer = frame.trimEnd().split("\n").at(-1) ?? "";
    expect(frame).toContain("/tmp/astro (main)");
    expect(frame).toMatch(/\bask$/m);
    expect(footer).not.toContain("turn(s)");
    expect(footer).not.toContain("tokens");
    expect(footer).not.toContain("n/a");
  } finally {
    instance.unmount();
  }
}, 20_000);

class AuthFailSession extends FakeSession {
  async send(): Promise<TurnResult> {
    throw new ProviderError("auth", "HTTP 401 do provider");
  }
}

test("erro de provider mostra o próximo passo na mesma linha (#480)", async () => {
  const instance = render(<TuiApp session={new AuthFailSession()} cwd="/tmp/astro" />);
  try {
    await waitFor(() => frameHas(instance, "enter sends"));
    instance.stdin.write("oi");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "check the credential with /provider"));
    expect(frameHas(instance, "error: HTTP 401 do provider · check the credential with /provider")).toBe(true);
  } finally {
    instance.unmount();
  }
});

test("estado repetido aparece uma vez só na sessão (#480)", async () => {
  const instance = render(<TuiApp session={new FakeSession()} cwd="/tmp/astro" />);
  try {
    await waitFor(() => frameHas(instance, "enter sends"), "footer frame", 15_000, () => lastFrameOf(instance));
    instance.stdin.write("/model p/m2");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "model: p/m2"), "footer frame", 15_000, () => lastFrameOf(instance));
    // volta para m1 e depois para m2: a terceira mensagem é idêntica à primeira
    instance.stdin.write("/model p/m1");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "model: p/m1"), "footer frame", 15_000, () => lastFrameOf(instance));
    instance.stdin.write("/model p/m2");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "p/m2 · /tmp/astro"), "footer frame", 15_000, () => lastFrameOf(instance));
    const frame = instance.lastFrame() ?? "";
    expect(frame.split("model: p/m2").length - 1).toBe(1);
  } finally {
    instance.unmount();
  }
}, 20_000);

test("comando comum repete a saída: só estado deduplica (#480)", async () => {
  const instance = render(<TuiApp session={new FakeSession()} cwd="/tmp/astro" />);
  try {
    await waitFor(() => frameHas(instance, "enter sends"));
    for (let index = 0; index < 2; index++) {
      instance.stdin.write("/clear");
      instance.stdin.write("\r");
      await waitFor(() => (instance.lastFrame() ?? "").split("context cleared").length - 1 >= index + 1);
    }
    const frame = instance.lastFrame() ?? "";
    expect(frame.split("context cleared").length - 1).toBe(2);
  } finally {
    instance.unmount();
  }
});


class ContextWarnSession extends FakeSession {
  async send(prompt: string): Promise<TurnResult> {
    const result = await super.send(prompt);
    return { ...result, warning: true, contextRatio: 0.85 };
  }
}

test("aviso de contexto: 1ª ocorrência só inline, repetições só no /log (#514, revisão B)", async () => {
  const instance = render(<TuiApp session={new ContextWarnSession()} cwd="/tmp/astro" />);
  try {
    await waitFor(() => frameHas(instance, "enter sends"));
    instance.stdin.write("oi1");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "eco:oi1"));
    instance.stdin.write("oi2");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "eco:oi2"));
    instance.stdin.write("/log");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "session log"));
    const frame = instance.lastFrame() ?? "";
    // #907: the transcript stays above the log screen, so one frame carries both surfaces.
    // The /log copy is the `[warning]` lane line; the inline copy has no lane prefix.
    // One lane line plus two `context 85%` occurrences proves the transcript copy appears
    // exactly once: one per surface, never a repeat inside one.
    expect(frame.split("[warning]").length - 1).toBe(1);
    expect(frame.split("context 85%").length - 1).toBe(2);
  } finally {
    instance.unmount();
  }
});

test("health: only transitions go to /log; repeating /provider use does not duplicate the line (#514, review B)", async () => {
  const session = new FakeSession();
  const instance = render(<TuiApp session={session} cwd="/tmp/astro" />);
  try {
    await waitFor(() => frameHas(instance, "enter sends"));
    for (let i = 0; i < 2; i++) {
      instance.stdin.write("/provider use p");
      instance.stdin.write("\r");
      await waitFor(() => frameHas(instance, "provider: p/m1"));
    }
    await waitFor(() => session.healthCalls >= 2);
    instance.stdin.write("/log");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "session log"));
    const frame = instance.lastFrame() ?? "";
    expect(frame.split("health:").length - 1).toBe(1);
  } finally {
    instance.unmount();
  }
});

test("budget: 1ª faixa de aviso sai só no toast e não entra no /log (#514, revisão B)", async () => {
  const session = new WarningBudgetSession();
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-log-budget-"));
  const instance = render(<TuiApp session={session} cwd={cwd} />);
  try {
    await waitFor(() => frameHas(instance, "enter sends"), "footer frame", 15_000, () => lastFrameOf(instance));
    instance.stdin.write("oi");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "high cost")); // efeito do budget já rodou
    instance.stdin.write("/log");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "session log"), "footer frame", 15_000, () => lastFrameOf(instance));
    expect((instance.lastFrame() ?? "").includes("high cost")).toBe(false);
  } finally {
    instance.unmount();
  }
}, 20_000);

test("quota: 1ª faixa de aviso sai só no toast e não entra no /log (#514, revisão B)", async () => {
  const session = new WarningQuotaSession();
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-log-quota-"));
  const instance = render(<TuiApp session={session} cwd={cwd} />);
  try {
    await waitFor(() => frameHas(instance, "enter sends"));
    instance.stdin.write("oi");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "quota d:")); // efeito da quota já rodou
    instance.stdin.write("/log");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "session log"));
    expect((instance.lastFrame() ?? "").includes("quota d:")).toBe(false);
  } finally {
    instance.unmount();
  }
});

test("aviso de contexto inline traz o percentual real e aparece uma vez (#480)", async () => {
  const instance = render(<TuiApp session={new ContextWarnSession()} cwd="/tmp/astro" />);
  try {
    await waitFor(() => frameHas(instance, "enter sends"));
    instance.stdin.write("oi");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "context 85%"));
    expect(frameHas(instance, "≥80%")).toBe(true);
  } finally {
    instance.unmount();
  }
});

test("/log abre a tela com o cabeçalho da sessão (endpoint incluso) e o buffer; esc volta (#514)", async () => {
  const instance = render(<TuiApp session={new FakeSession()} cwd="/tmp/astro" />);
  try {
    await waitFor(() => frameHas(instance, "enter sends"), "footer frame", 15_000, () => lastFrameOf(instance));
    instance.stdin.write("/log");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "session log"), "footer frame", 15_000, () => lastFrameOf(instance));
    const frame = (instance.lastFrame() ?? "").replace(/\s+/g, " ");
    expect(frame).toMatch(/ASTRO v\S+ · p\/m1 · endpoint/);
    // o header principal continua sem endpoint (#520)
    instance.stdin.write("\u001b");
    await waitFor(() => frameHas(instance, "enter sends"), "footer frame", 15_000, () => lastFrameOf(instance));
    const back = instance.lastFrame() ?? "";
    expect(back.split("\n")[0] ?? "").not.toContain("endpoint");
    expect(((instance.lastFrame() ?? "").trimEnd().split("\n").at(-1) ?? "").endsWith("ask")).toBe(true);
  } finally {
    instance.unmount();
  }
}, 20_000);

test("turn completed and the per-turn line go to the buffer; /log <n> shows only the last n (#514)", async () => {
  const instance = render(<TuiApp session={new FakeSession()} cwd="/tmp/astro" />);
  try {
    await waitFor(() => frameHas(instance, "enter sends"), "footer frame", 15_000, () => lastFrameOf(instance));
    instance.stdin.write("oi");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "eco:oi"), "footer frame", 15_000, () => lastFrameOf(instance));
    instance.stdin.write("/log 2");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "session log"), "footer frame", 15_000, () => lastFrameOf(instance));
    let frame = (instance.lastFrame() ?? "").replace(/\s+/g, " ");
    expect(frame).toContain("turn completed");
    expect(frame).toContain("[p/m1] 10/5 tokens");
    expect(frame).not.toContain("step(s)");
    instance.stdin.write("\u001b");
    await waitFor(() => frameHas(instance, "enter sends"), "footer frame", 15_000, () => lastFrameOf(instance));
    instance.stdin.write("/log 1");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "session log"), "footer frame", 15_000, () => lastFrameOf(instance));
    frame = (instance.lastFrame() ?? "").replace(/\s+/g, " ");
    expect(frame).toContain("[p/m1] 10/5 tokens");
    expect(frame).not.toContain("turn completed");
  } finally {
    instance.unmount();
  }
}, 20_000);

test("/provider abre a tela, seta direita lista modelos e enter troca o modelo da sessao (#555)", async () => {
  const session = new FakeSession();
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-555-"));
  const home = mkdtempSync(join(tmpdir(), "astro-tui-555-home-"));
  const mgr = new ProfileManager({
    project: validateConfig({
      providers: { p: { kind: "openai-compat", baseUrl: "https://p.example/v1", credentialRef: "KEY" } },
      models: [{ provider: "p", id: "m1", tags: ["writing-code"], context: 8192 }],
      agent: { model: "p/m1", tools: [] as string[] },
      paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
    }),
    env: { ASTRO_HOME: home },
  });
  const instance = render(<TuiApp session={session} cwd={cwd} manager={mgr} />);
  try {
    instance.stdin.write("/provider");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "enter activate"), "footer frame", 15_000, () => lastFrameOf(instance));
    // a tela monta após o comando; espera o useInput registrar antes de enviar teclas
    await new Promise((r) => setTimeout(r, 150));
    instance.stdin.write("\u001B[C");
    await waitFor(() => frameHas(instance, "Models for"), "footer frame", 15_000, () => lastFrameOf(instance));
    await waitFor(() => frameHas(instance, "p/m2 active context 4096"), "footer frame", 15_000, () => lastFrameOf(instance));
    instance.stdin.write("\u001B[B");
    await waitFor(() => frameHas(instance, "> p/m2"), "footer frame", 15_000, () => lastFrameOf(instance));
    instance.stdin.write("\r");
    await waitFor(() => session.model === "p/m2");
    await waitFor(() => frameHas(instance, "enter activate")); // voltou à lista de providers
    instance.stdin.write("\u001b"); // esc fecha a tela
    await waitFor(() => frameHas(instance, "model: p/m2"), "footer frame", 15_000, () => lastFrameOf(instance));
    const config = JSON.parse(readFileSync(globalTuiConfigPath(), "utf8")) as { lastModel?: string; lastProvider?: string };
    expect(config.lastModel).toBe("p/m2");
    expect(config.lastProvider).toBe("p");
  } finally {
    instance.unmount();
  }
}, 20_000);

test("digitar durante o turno enfileira e envia ao fim do turno (#560)", async () => {
  const session = new FakeSession();
  const gate = new TurnGate();
  session.gate = gate; // the turn parks: the queue frames cannot be missed (#628)
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-queue-"));
  const instance = render(<TuiApp session={session} cwd={cwd} />);
  try {
    instance.stdin.write("demora");
    instance.stdin.write("\r");
    await waitFor(() => gate.parked === 1 && (frameHas(instance, "▸ responding") || frameHas(instance, "▸ thinking")), "first turn in flight");
    instance.stdin.write("outra");
    instance.stdin.write("\r");
    // RED: hoje o input durante o turno é descartado; com a fila aparece o indicador
    await waitFor(() => frameHas(instance, "queue: 1"), "queued line counted");
    gate.release();
    await waitFor(() => gate.parked === 1 && session.sent.includes("outra"), "queued line sent at the end of the turn");
    expect(session.sent).toEqual(["demora", "outra"]);
    gate.release();
    await waitFor(() => frameHas(instance, "eco:outra"), "queued turn answered");
  } finally {
    instance.unmount();
  }
}, 20_000); // deterministic waits; the budget only bounds a regression fail (#628)

test("blocos visuais distintos: user, shell (comando/cwd/exit) e resposta (#560)", async () => {
  const shell = {
    enabled: true,
    run: async (command: string) => ({ output: `saida:${command}`, isError: false }),
  };
  const session = new FakeSession();
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-shellblock-"));
  const instance = render(<TuiApp session={session} cwd={cwd} shell={shell} />);
  try {
    instance.stdin.write("!echo oi");
    instance.stdin.write("\r");
    await waitFor(() => instance.lastFrame()?.includes("saida:echo oi") === true);
    const frame = (instance.lastFrame() ?? "").replace(/\s+/g, " ");
    expect(frame).toContain("▌ !echo oi"); // bloco do usuário
    expect(frame).toContain("$ echo oi"); // RED: bloco shell com comando não existe hoje
    expect(frame).toContain(`cwd: ${cwd}`);
    expect(frame).toContain("exit: 0");
    instance.stdin.write("oi");
    instance.stdin.write("\r");
    await waitFor(() => instance.lastFrame()?.includes("eco:oi") === true); // bloco resposta
  } finally {
    instance.unmount();
  }
});

test("bloco thinking (stream) é visível durante o turno e recolhe com ctrl+t (#560)", async () => {
  class Stream extends FakeSession {
    override async send(
      prompt: string,
      signal?: AbortSignal,
      _onToken?: (text: string) => void,
      _attachments?: Parameters<ChatSession["send"]>[3],
      turn?: SendTurnOptions,
    ): Promise<TurnResult> {
      turn?.observer?.({ kind: "reasoning.delta", turnId: "t", text: "raciocínio parcial\n", at: at() });
      return super.send(prompt, signal); // parks on the gate (#628): the live turn stays observable
    }
  }
  const session = new Stream();
  const gate = new TurnGate();
  session.gate = gate;
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-thinking-"));
  const instance = render(<TuiApp session={session} cwd={cwd} />);
  try {
    instance.stdin.write("oi");
    instance.stdin.write("\r");
    await waitFor(() => gate.parked === 1 && frameHas(instance, "▸ reasoning"), "live reasoning as one collapsed line");
    // Collapsed by default: the body is not on screen until the user asks for it.
    expect(instance.lastFrame()).not.toContain("raciocínio parcial");
    instance.stdin.write("\u0014"); // ctrl+t revela o corpo do raciocínio
    await waitFor(() => frameHas(instance, "raciocínio parcial"), "reasoning body revealed by ctrl+t");
    gate.release();
    await waitFor(() => frameHas(instance, "eco:oi"), "turn answered");
  } finally {
    instance.unmount();
  }
}, 20_000); // deterministic waits; the budget only bounds a regression fail (#628)

test("Enter decides once: applies the highlighted completion and runs it (#741, #560)", async () => {
  const session = new FakeSession();
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-enter-"));
  const instance = render(<TuiApp session={session} cwd={cwd} />);
  try {
    instance.stdin.write("/re");
    await waitFor(() => instance.lastFrame()?.includes("/resume") === true);
    // One press applies the completion and runs it: no second Enter (#741).
    instance.stdin.write("\r");
    await waitFor(() => instance.lastFrame()?.includes("no persistence configured") === true);

    instance.stdin.write("/clear");
    instance.stdin.write("\r"); // exact line: the first Enter runs it
    await waitFor(() => instance.lastFrame()?.includes("context cleared") === true);
    expect(session.cleared).toBe(1);
  } finally {
    instance.unmount();
  }
});

test("/log mostra as lanes separadas por prefixo [lane] (#560)", async () => {
  const session = new FakeSession();
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-lanes-"));
  const instance = render(<TuiApp session={session} cwd={cwd} />);
  try {
    instance.stdin.write("oi");
    instance.stdin.write("\r");
    await waitFor(() => instance.lastFrame()?.includes("eco:oi") === true);
    instance.stdin.write("/log");
    instance.stdin.write("\r");
    await waitFor(() => instance.lastFrame()?.includes("[turn]") === true); // RED: hoje sem prefixo de lane
    expect(instance.lastFrame()).toContain("[session]");
  } finally {
    instance.unmount();
  }
});

test("turno com erro não fatal não engole a fila: drena ao fim do turno (#561)", async () => {
  const session = new FakeSession();
  const gate = new TurnGate();
  session.gate = gate; // the turn parks: the queue frames cannot be missed (#628)
  session.failNext = true; // 1º turno quebra com erro não fatal
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-queue-err-"));
  const instance = render(<TuiApp session={session} cwd={cwd} />);
  try {
    instance.stdin.write("falha");
    instance.stdin.write("\r");
    await waitFor(() => gate.parked === 1 && (frameHas(instance, "▸ responding") || frameHas(instance, "▸ thinking")), "first turn in flight");
    instance.stdin.write("depois");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "queue: 1"), "queued line counted");
    gate.release();
    await waitFor(() => frameHas(instance, "error: boom"), "failed turn reported");
    // caminho de falha: o erro do turno não pode descartar o enfileirado
    await waitFor(() => gate.parked === 1, "queued prompt started its turn");
    gate.release();
    await waitFor(() => frameHas(instance, "eco:depois"), "queued prompt answered");
    expect(session.sent).toEqual(["falha", "depois"]);
    await waitFor(() => !(instance.lastFrame() ?? "").includes("queue:"), "queue indicator cleared");
  } finally {
    instance.unmount();
  }
}, 20_000); // deterministic waits; the budget only bounds a regression fail (#628)

test("fila com comando de barra + prompt drena em ordem FIFO após o turno (#561)", async () => {
  const session = new FakeSession();
  const gate = new TurnGate();
  session.gate = gate; // the turn parks: the queue frames cannot be missed (#628)
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-queue-fifo-"));
  const instance = render(<TuiApp session={session} cwd={cwd} />);
  try {
    instance.stdin.write("um");
    instance.stdin.write("\r");
    await waitFor(() => gate.parked === 1 && (frameHas(instance, "▸ responding") || frameHas(instance, "▸ thinking")), "first turn in flight");
    instance.stdin.write("/clear");
    instance.stdin.write("\r"); // linha exata: entra na fila (não roda durante o turno)
    instance.stdin.write("dois");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "queue: 2"), "both queued entries counted");
    expect(gate.release()).toBe(true);
    await waitFor(() => session.cleared === 1 && frameHas(instance, "context cleared"), "/clear ran first");
    await waitFor(() => gate.parked === 1, "prompt after the bar command started its turn");
    gate.release();
    await waitFor(() => frameHas(instance, "eco:dois"), "queued prompt answered");
    expect(session.sent).toEqual(["um", "dois"]); // comando não vira prompt
    expect(session.cleared).toBe(1);
  } finally {
    instance.unmount();
  }
}, 20_000); // deterministic waits; the budget only bounds a regression fail (#628)

test("erro fatal com item na fila encerra a sessão sem enviar o enfileirado (#561)", async () => {
  class FatalSlow extends FakeSession {
    override async send(prompt: string): Promise<TurnResult> {
      this.sent.push(prompt);
      await this.gate!.enter(); // parks on the gate, then fails fatally (#628)
      throw new Error("budget", { cause: new BudgetExceededError("limit", {} as never) });
    }
  }
  let exits = 0;
  const session = new FatalSlow();
  const gate = new TurnGate();
  session.gate = gate;
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-queue-fatal-"));
  const instance = render(<TuiApp session={session} cwd={cwd} onExit={() => { exits++; }} />);
  try {
    instance.stdin.write("vai falhar");
    instance.stdin.write("\r");
    await waitFor(() => gate.parked === 1 && (frameHas(instance, "▸ responding") || frameHas(instance, "▸ thinking")), "first turn in flight");
    instance.stdin.write("nao envia");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "queue: 1"), "queued line counted");
    gate.release();
    await waitFor(() => exits === 1 && frameHas(instance, "error: budget"), "fatal turn closed the session");
    expect(session.sent).toEqual(["vai falhar"]); // fila descartada junto com a sessão
    expect(instance.lastFrame()).toContain("error: budget");
  } finally {
    instance.unmount();
  }
}, 20_000);

const at = (): string => new Date().toISOString();
const reasoningDeltaEvent = (text: string): TurnEvent => ({ kind: "reasoning.delta", turnId: "t", text, at: at() });
const reasoningEvent = (text: string): TurnEvent => ({ kind: "reasoning", turnId: "t", text, at: at() });
const toolStartEvent = (): TurnEvent => ({
  kind: "tool.start", turnId: "t", callId: "c1", name: "read_file", arguments: JSON.stringify({ path: "src/a.ts" }), at: at(),
});

class ReasoningSession extends FakeSession {
  park: TurnGate | undefined;
  override async send(
    prompt: string,
    signal?: AbortSignal,
    onToken?: (text: string) => void,
    _attachments?: Parameters<ChatSession["send"]>[3],
    turn?: SendTurnOptions,
  ): Promise<TurnResult> {
    void signal;
    this.sent.push(prompt);
    onToken?.("parcial");
    turn?.observer?.(reasoningDeltaEvent("pensando um"));
    turn?.observer?.(reasoningDeltaEvent(" dois"));
    turn?.observer?.(toolStartEvent());
    turn?.observer?.(reasoningEvent("pensando um dois completo"));
    if (this.park !== undefined) await this.park.enter();
    return {
      final: `eco:${prompt}`, model: this.model, steps: 1, tokensIn: 10, tokensOut: 5, costUsd: 0.001,
      totalTokensIn: 10, totalTokensOut: 5, totalCostUsd: 0.001, contextTokens: 10, contextLimit: 100,
      contextRatio: 0.1, warning: false, trimmed: false, servedModels: [],
    };
  }
}

test("live reasoning deltas grow the timeline entry while busy and the final block commits once (#679)", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-reasoning-live-"));
  const session = new ReasoningSession();
  const park = new TurnGate();
  session.park = park;
  const instance = render(<TuiApp session={session} cwd={cwd} />);
  try {
    instance.stdin.write("olá");
    instance.stdin.write("\r");
    await waitFor(() => park.parked === 1 && frameHas(instance, "▸ reasoning"), "live reasoning in the timeline");
    // Collapsed while busy: one header line, and the body only after ctrl+t.
    expect(instance.lastFrame()).not.toContain("completo");
    await new Promise((resolve) => setTimeout(resolve, 150));
    instance.stdin.write("\u0014");
    await waitFor(() => frameHas(instance, "completo"), "reasoning body revealed by ctrl+t");
    park.release();
    await waitFor(() => frameHas(instance, "eco:olá"), "turn answered");
    const frame = instance.lastFrame() ?? "";
    expect(frame).not.toContain("pensando…"); // no busy block survives the turn (#729)
    expect(frame).toContain("▸ reasoning"); // one collapsed entry in the committed timeline
  } finally {
    instance.unmount();
  }
}, 20_000);

test("verbosity minimal renders only the thinking word while busy and no reasoning/tool lines (#679)", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-verbosity-minimal-"));
  saveTuiConfig(cwd, { verbosity: "minimal" });
  const session = new ReasoningSession();
  const park = new TurnGate();
  session.park = park;
  const instance = render(<TuiApp session={session} cwd={cwd} />);
  try {
    instance.stdin.write("olá");
    instance.stdin.write("\r");
    await waitFor(() => park.parked === 1 && (frameHas(instance, "▸ responding") || frameHas(instance, "▸ thinking")), "thinking word");
    const busy = instance.lastFrame() ?? "";
    expect(busy).not.toContain("pensando um dois");
    expect(busy).not.toContain("parcial");
    expect(busy).not.toContain("▸ reasoning");
    expect(busy).not.toContain("read_file");
    park.release();
    await waitFor(() => frameHas(instance, "eco:olá"), "turn answered");
    const done = instance.lastFrame() ?? "";
    expect(done).not.toContain("▸ reasoning");
    expect(done).not.toContain("read_file");
  } finally {
    instance.unmount();
  }
});

test("verbosity full expands reasoning and tool lines live and in the committed turn (#679)", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-verbosity-full-"));
  saveTuiConfig(cwd, { verbosity: "full" });
  const session = new ReasoningSession();
  const park = new TurnGate();
  session.park = park;
  const instance = render(<TuiApp session={session} cwd={cwd} />);
  // The live area is capped to the terminal height (#726): a tall terminal keeps the
  // expanded body on screen, which is what this test observes.
  Object.defineProperty(instance.stdout, "columns", { get: () => 120, configurable: true });
  Object.defineProperty(instance.stdout, "rows", { get: () => 60, configurable: true });
  instance.stdout.emit("resize");
  try {
    instance.stdin.write("olá");
    instance.stdin.write("\r");
    await waitFor(() => park.parked === 1 && frameHas(instance, "▸ reasoning"), "expanded live reasoning");
    expect(instance.lastFrame()).toContain("read_file");
    park.release();
    await waitFor(() => frameHas(instance, "eco:olá"), "turn answered");
    const done = instance.lastFrame() ?? "";
    expect(done).toContain("pensando um dois completo");
    expect(done).toContain("read_file");
  } finally {
    instance.unmount();
  }
});

test("/timeline full switches runtime verbosity live and persists tui.json (#679)", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-timeline-cmd-"));
  const session = new ReasoningSession();
  const park = new TurnGate();
  session.park = park;
  const instance = render(<TuiApp session={session} cwd={cwd} />);
  // A tall terminal keeps the expanded body visible inside the live-area cap (#726).
  Object.defineProperty(instance.stdout, "columns", { get: () => 120, configurable: true });
  Object.defineProperty(instance.stdout, "rows", { get: () => 60, configurable: true });
  instance.stdout.emit("resize");
  try {
    instance.stdin.write("/timeline full");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "timeline: full"), "/timeline confirms the new level");
    const saved = JSON.parse(readFileSync(projectTuiConfigPath(cwd), "utf8")) as { verbosity?: string };
    expect(saved.verbosity).toBe("full");
    instance.stdin.write("olá");
    instance.stdin.write("\r");
    await waitFor(
      () => park.parked === 1 && frameHas(instance, "▸ reasoning"),
      "full expands live reasoning after the command",
    );
    expect(instance.lastFrame()).toContain("read_file");
    park.release();
    await waitFor(() => frameHas(instance, "eco:olá"), "turn answered");
  } finally {
    instance.unmount();
  }
});

test("a pending question opens the panel above the timeline and Enter answers the tool (Q4, #838)", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-question-panel-"));
  const session = new FakeSession();
  const bridge = createQuestionBridge();
  const instance = render(<TuiApp session={session} cwd={cwd} questionBridge={bridge} />);
  try {
    const answers = bridge.ask([{
      id: "q1",
      header: "Runtime",
      question: "Use Docker?",
      options: [{ label: "yes", description: "x" }, { label: "no", description: "y" }],
      multiple: false,
    }]);
    await waitFor(() => frameHas(instance, "Use Docker?"), "question panel", 15_000, () => lastFrameOf(instance));
    expect(instance.lastFrame() ?? "").toContain("╭─ Runtime");
    // The panel mounts from a bridge update outside React's input path, so its `useInput`
    // effect lands one tick after the frame: let it register before the first key.
    await new Promise((resolve) => setTimeout(resolve, 60));
    let resolved: Awaited<typeof answers> | undefined;
    void answers.then((value) => { resolved = value; });
    instance.stdin.write("\r");
    await waitFor(() => resolved !== undefined, "answer resolved", 15_000, () => lastFrameOf(instance));
    expect(resolved).toEqual([{ choice: ["yes"], text: "" }]);
    await waitFor(() => !frameHas(instance, "Use Docker?"), "panel closed after the answer", 15_000, () => lastFrameOf(instance));
  } finally {
    instance.unmount();
  }
});

test("/question opens the manual panel and esc dismisses it as a graceful stop (Q4, #838)", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-question-cmd-"));
  const session = new FakeSession();
  const bridge = createQuestionBridge();
  const instance = render(<TuiApp session={session} cwd={cwd} questionBridge={bridge} />);
  try {
    instance.stdin.write("/question");
    instance.stdin.write("\r");
    await waitFor(() => frameHas(instance, "Which runtime should the tests use?"), "manual question panel", 15_000, () => lastFrameOf(instance));
    await new Promise((resolve) => setTimeout(resolve, 60));
    instance.stdin.write("\u001b");
    await waitFor(() => frameHas(instance, "question: dismissed"), "dismissal logged", 15_000, () => lastFrameOf(instance));
    expect(instance.lastFrame() ?? "").not.toContain("Which runtime should the tests use?");
    // `/question` opens the panel only: it must not start a model turn.
    expect(session.sent).toEqual([]);
  } finally {
    instance.unmount();
  }
});

