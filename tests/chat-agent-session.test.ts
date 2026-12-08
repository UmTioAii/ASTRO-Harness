import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auditor } from "../src/audit";
import { AgentSession } from "../src/chat/agent-session";
import type { TurnEvent } from "../src/chat/turn-events";
import type { LoadedAttachment } from "../src/attachments/model";
import { loadConfig, loadConfigRaw } from "../src/core/config";
import type { PermissionMode } from "../src/permissions";
import type { ChatMessage } from "../src/providers/types";
import { Ledger } from "../src/ledger";
import { canonicalFolder, TrustedFolders, trustStatePath } from "../src/trust";
import { FAKE_PRIVATE_ACL, testEnv } from "./setup";
import { statusLine } from "../src/chat/repl";

interface Body { model?: string; messages?: ChatMessage[] }

function setup(opts: {
  context?: number;
  reply?: (call: number, body: Body) => Response;
  budget?: Record<string, unknown>;
  quota?: Record<string, unknown>;
  compaction?: Record<string, unknown>;
  preset?: "default" | "control";
} = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "astro-chat-session-"));
  const bodies: Body[] = [];
  let call = 0;
  const server = Bun.serve({ port: 0, async fetch(req) {
    call++;
    const body = (await req.json()) as Body;
    bodies.push(body);
    return opts.reply?.(call, body) ?? final("ok");
  } });
  const configPath = join(cwd, "astro.config.json");
  writeFileSync(configPath, JSON.stringify({
    providers: {
      p: { kind: "openai-compat", baseUrl: `http://127.0.0.1:${server.port}/v1`, credentialRef: "KEY" },
      q: { kind: "openai-compat", baseUrl: `http://127.0.0.1:${server.port}/v1`, credentialRef: "KEY_Q" },
    },
    models: [
      { provider: "p", id: "m1", tags: ["writing-code"], context: opts.context ?? 8192,
        capabilities: { vision: true },
        price: { inputPerM: 1, outputPerM: 1, fonte: "t", verificado: false } },
      { provider: "p", id: "m2", tags: ["writing-code"], context: opts.context ?? 8192,
        price: { inputPerM: 1, outputPerM: 1, fonte: "t", verificado: false } },
      { provider: "q", id: "m2", tags: ["writing-code"], context: opts.context ?? 8192 },
    ],
    agent: { model: "p/m1", maxSteps: 3, tools: [] },
    ...(opts.budget === undefined ? {} : { budget: opts.budget }),
    ...(opts.quota === undefined ? {} : { quota: opts.quota }),
    ...(opts.compaction === undefined ? {} : { compaction: opts.compaction }),
    ...(opts.preset === undefined ? {} : { preset: opts.preset }),
    paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
  }));
  return {
    cwd, configPath, bodies,
    session: (extra: Record<string, unknown> = {}) => new AgentSession({ configPath, cwd, env: testEnv({ KEY: "k" }), systemPrompt: "sys", ...extra }),
    stop: () => server.stop(true),
  };
}

const final = (content: string, tin = 10, tout = 5): Response =>
  Response.json({ choices: [{ message: { content } }], usage: { prompt_tokens: tin, completion_tokens: tout } });

const toolCall = (id = "c1"): Response => Response.json({ choices: [{ message: { content: "", tool_calls: [{ id, type: "function",
  function: { name: "ghost", arguments: "{}" } }] } }], usage: { prompt_tokens: 10, completion_tokens: 5 } });

describe("AgentSession (T1, #62)", () => {
  test("multi-turn envia histórico e acumula tokens/custo no mesmo run", async () => {
    const { cwd, bodies, session, stop } = setup();
    const chat = session();
    const events: TurnEvent[] = [];
    try {
      const first = await chat.send("primeiro", undefined, undefined, undefined, {
        observer: (event) => { events.push(event); },
      });
      expect(first.final).toBe("ok");
      expect(events.map((event) => event.kind)).toEqual(["round.start", "turn.end"]);
      expect(events[1]).toMatchObject({ status: "done" });
      expect(bodies[0]!.messages?.map((m) => m.content)).toEqual(["sys", "primeiro"]);
      const second = await chat.send("segundo");
      expect(second.totalTokensIn).toBe(20);
      expect(second.totalTokensOut).toBe(10);
      expect(bodies[1]!.messages?.map((m) => m.content)).toEqual(["sys", "primeiro", "ok", "segundo"]);
      const ledger = new Ledger(join(cwd, ".astro", "ledger.jsonl"));
      expect(ledger.readAll().filter((e) => e.run === chat.id)).toHaveLength(2);
      expect(chat.snapshot()).toMatchObject({ turns: 2, tokensIn: 20 });
      await chat.clear();
      expect(chat.snapshot().turns).toBe(2); // acumulados da sessão continuam
      expect(chat.messages.map((m) => m.content)).toEqual(["sys"]);
    } finally {
      chat.close();
      stop();
    }
  });
  test("turno com imagem não persiste base64 no histórico nem no snapshot", async () => {
    const { cwd, session, stop } = setup();
    // ACL fake injetado: no runner windows do CI o PowerShell real estoura o timeout.
    const chat = session({ artifactCheckPrivate: () => true, artifactHardenPrivate: () => FAKE_PRIVATE_ACL });
    const pngData = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    try {
      const attachment: LoadedAttachment = { kind: "image", path: join(cwd, "a.png"), name: "a.png", sizeBytes: 70, mediaType: "image/png", data: pngData, hash: "0".repeat(64) };
      await chat.send("olhe", undefined, undefined, undefined, { attachments: [attachment], approveAttachment: () => true });
      const snapshot = chat.snapshot(), json = JSON.stringify(snapshot);
      expect(snapshot.messages.some((m) => m.images !== undefined)).toBe(false);
      expect(json).not.toContain("dataBase64");
      expect(json).not.toContain(pngData);
      const metas = snapshot.messages.flatMap((m) => m.attachments ?? []);
      expect(metas[0]).toMatchObject({ kind: "image", name: "a.png" });
      expect(metas[0]?.ref).toBeString();
    } finally { chat.close(); stop(); }
  });

  test("artifactCheckPrivate injetado chega ao store de imagens e falha fechado", async () => {
    const { cwd, session, bodies, stop } = setup();
    const chat = session({ artifactCheckPrivate: () => false });
    const pngData = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    try {
      const attachment: LoadedAttachment = { kind: "image", path: join(cwd, "a.png"), name: "a.png", sizeBytes: 70, mediaType: "image/png", data: pngData, hash: "0".repeat(64) };
      await expect(chat.send("olhe", undefined, undefined, undefined, { attachments: [attachment], approveAttachment: () => true }))
        .rejects.toMatchObject({ name: "AttachmentError", code: "attachment_root_invalid" });
      expect(bodies).toHaveLength(0);
    } finally { chat.close(); stop(); }
  });
  test("emite run.started/chat.prompt/run.completed por sessão (só taskHash)", async () => {
    const { cwd, session, stop } = setup();
    const chat = session();
    try {
      await chat.send("segredo do usuário");
      await chat.send("segundo");
      chat.close();
      chat.close();
      const events = new Auditor(join(cwd, ".astro", "audit.jsonl")).readAll();
      expect(events.filter((e) => e.tipo === "run.started")).toHaveLength(1);
      expect(events.filter((e) => e.tipo === "run.completed")).toHaveLength(1);
      expect(events.find((e) => e.tipo === "run.completed")?.payload).toMatchObject({ steps: 2, turns: 2, session: true });
      const prompts = events.filter((e) => e.tipo === "chat.prompt");
      expect(prompts).toHaveLength(2);
      expect((prompts[0]!.payload as { taskHash?: string }).taskHash).toMatch(/^[0-9a-f]{16}$/);
      expect(JSON.stringify(events)).not.toContain("segredo do usuário");
      const seqs = new Auditor(join(cwd, ".astro", "audit.jsonl")).readAll().map((e) => e.seq);
      expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
      expect(new Set(seqs).size).toBe(seqs.length);
    } finally {
      stop();
    }
  });
  test("troca de modelo em runtime chega ao próximo turno; inválido falha", async () => {
    const { bodies, session, stop } = setup();
    const chat = session();
    try {
      expect(chat.listModels()).toEqual(["p/m1", "p/m2", "q/m2"]);
      expect(chat.listModelInfo().map((model) => model.ref)).toEqual(["p/m1", "p/m2", "q/m2"]);
      expect(chat.listModelInfo()[0]).toMatchObject({
        provider: "p", id: "m1", tags: ["writing-code"], context: 8192, status: "active",
        price: { inputPerM: 1, outputPerM: 1, fonte: "t", verificado: false },
      });
      chat.setModel("p/m2");
      await chat.send("depois");
      expect(bodies[0]!.model).toBe("m2");
      expect(() => chat.setModel("p/ghost")).toThrow(/model/);
      expect(chat.snapshot().model).toBe("p/m2");
    } finally {
      chat.close();
      stop();
    }
  });
  test("lista e troca de provider preservando o id quando possível", () => {
    const { session, stop } = setup();
    const chat = session();
    try {
      expect(chat.listProviders().map((provider) => provider.name)).toEqual(["p", "q"]);
      expect(chat.listProviders().find((provider) => provider.name === "q")).toMatchObject({
        kind: "openai-compat", credentialRef: "KEY_Q", models: ["m2"],
      });
      chat.setModel("p/m2");
      expect(chat.setProvider("q")).toBe("q/m2");
      expect(chat.setProvider("p")).toBe("p/m2");
      expect(() => chat.setProvider("ghost")).toThrow(/is not configured/);
    } finally {
      chat.close();
      stop();
    }
  });
  test("approveSwap é repassado e governa o fallback no turno", async () => {
    const down = Bun.serve({ port: 0, fetch: async () => new Response("boom", { status: 500 }) });
    const up = Bun.serve({ port: 0, fetch: async () => final("veio do B") });
    const cwd = mkdtempSync(join(tmpdir(), "astro-chat-swap-"));
    const configPath = join(cwd, "astro.config.json");
    writeFileSync(configPath, JSON.stringify({
      providers: {
        a: { kind: "openai-compat", baseUrl: `http://127.0.0.1:${down.port}/v1`, credentialRef: "KEY_A", priority: 1, fallback: ["b"], maxRetries: 0 },
        b: { kind: "openai-compat", baseUrl: `http://127.0.0.1:${up.port}/v1`, credentialRef: "KEY_B", priority: 2 },
      },
      models: [
        { provider: "a", id: "m1", tags: ["writing-code"], context: 4096 },
        { provider: "b", id: "m1", tags: ["writing-code"], context: 4096 },
      ],
      agent: { model: "a/m1", maxSteps: 2, tools: [] },
      paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
    }));
    let asked = 0;
    const chat = new AgentSession({
      configPath, cwd, env: testEnv({ KEY_A: "ka", KEY_B: "kb" }),
      approveSwap: () => { asked++; return true; },
    });
    try {
      const result = await chat.send("x");
      expect(asked).toBe(1);
      expect(result.final).toBe("veio do B");
    } finally {
      chat.close();
      down.stop(true);
      up.stop(true);
    }
  });
  test("onBudgetExceeded é repassado ao runTask", async () => {
    const { session, stop } = setup({ budget: { scope: "day", limitUsd: 0 } });
    let asked = 0;
    const chat = session({ onBudgetExceeded: () => { asked++; return "continue_same"; } });
    try {
      const result = await chat.send("x");
      expect(asked).toBe(1);
      expect(result.final).toBe("ok");
    } finally {
      chat.close();
      stop();
    }
  });
  test("context guard descarta o turno antigo no nível da sessão", async () => {
    const { bodies, session, stop } = setup({ context: 10 });
    const chat = session();
    try {
      await chat.send("a".repeat(20));
      const result = await chat.send("b".repeat(20));
      expect(result.warning).toBe(true);
      expect(result.trimmed).toBe(true);
      expect(bodies[1]!.messages?.map((m) => m.content)).not.toContain("a".repeat(20));
      expect(bodies[1]!.messages?.[0]).toEqual({ role: "system", content: "sys" });
    } finally {
      chat.close();
      stop();
    }
  });
  test("turno falho não entra no histórico, mas o custo gasto conta", async () => {
    const { session, stop } = setup({ reply: (call) => (call === 1 ? toolCall() : new Response("boom", { status: 400 })) });
    const chat = session();
    try {
      await expect(chat.send("falha")).rejects.toBeDefined();
      const snapshot = chat.snapshot();
      expect(snapshot.messages).toHaveLength(1);
      expect(snapshot.turns).toBe(0);
      expect(snapshot.tokensIn).toBe(10); // uso da 1ª chamada não some
      expect(snapshot.costUsd).toBeGreaterThan(0);
    } finally {
      chat.close();
      stop();
    }
  });
  test("send concorrente e pós-close falham claro", async () => {
    const { session, stop } = setup();
    const chat = session();
    try {
      const results = await Promise.allSettled([chat.send("A"), chat.send("B")]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
      chat.close();
      await expect(chat.send("depois")).rejects.toThrow(/session closed/);
    } finally {
      stop();
    }
  });
  test("budget negado encerra a sessão (sem segundo turno)", async () => {
    const { cwd, session, stop } = setup({ budget: { scope: "day", limitUsd: 0 } });
    const chat = session();
    try {
      await expect(chat.send("x")).rejects.toThrow(/budget/);
      await expect(chat.send("y")).rejects.toThrow(/session closed/);
      chat.close();
      const completed = new Auditor(join(cwd, ".astro", "audit.jsonl")).readAll()
        .filter((e) => e.tipo === "run.completed");
      expect(completed).toHaveLength(1);
    } finally {
      stop();
    }
  });
});

describe("AgentSession resume (T2, #63)", () => {
  test("retoma mensagens e acumulados sem duplicar o system", async () => {
    const { bodies, session, stop } = setup();
    const chat = session();
    try {
      await chat.resume({
        id: "old", startedAt: "2026-10-01T10:00:00.000Z", model: "p/m1",
        messages: [
          { role: "system", content: "antigo" },
          { role: "user", content: "velho" },
          { role: "assistant", content: "resp" },
        ],
        turns: 2, rounds: 9, tokensIn: 20, tokensOut: 10, costUsd: 0.5,
      });
      expect(chat.snapshot()).toMatchObject({ turns: 2, rounds: 9, tokensIn: 20, tokensOut: 10, costUsd: 0.5, model: "p/m1" });
      const result = await chat.send("novo");
      expect(bodies[0]!.messages?.map((message) => message.content)).toEqual(["sys", "velho", "resp", "novo"]);
      expect(result.totalTokensIn).toBe(30);
    } finally {
      chat.close();
      stop();
    }
  });

  test("clear esquece a origem retomada", async () => {
    const { session, stop } = setup();
    const chat = session();
    try {
      await chat.resume({
        id: "old", startedAt: "2026-10-01T10:00:00.000Z", model: "p/m1",
        messages: [{ role: "user", content: "velho" }], turns: 1, tokensIn: 1, tokensOut: 1, costUsd: null,
      });
      expect(chat.snapshot().resumedFrom).toEqual({ id: "old", startedAt: "2026-10-01T10:00:00.000Z" });
      await chat.clear();
      expect(chat.snapshot().resumedFrom).toBeUndefined();
    } finally {
      chat.close();
      stop();
    }
  });

  test("compact redige segredo, registra uso e força zera o breaker (I-03/CMP-6)", async () => {
    const { cwd, bodies, session, stop } = setup();
    const chat = session();
    const secret = "sk-live-0123456789abcdef";
    try {
      await chat.send(`minha chave é ${secret}`);
      await chat.compact();
      const summaryBody = bodies.at(-1)!;
      expect(summaryBody.messages?.[0]?.content).toContain("Summarize the conversation below concisely");
      expect(JSON.stringify(summaryBody)).toContain("[REDACTED]");
      expect(JSON.stringify(summaryBody)).not.toContain(secret);

      const ledger = new Ledger(join(cwd, ".astro", "ledger.jsonl"));
      // send + resumo
      expect(ledger.readAllEntries().filter((entry) => entry.kind === "usage")).toHaveLength(2);

      await chat.compact(true);
      const audit = new Auditor(join(cwd, ".astro", "audit.jsonl")).readAll();
      expect(audit.some((event) => event.tipo === "compaction.manual" && event.payload.forced === true)).toBe(true);
    } finally {
      chat.close();
      stop();
    }
  });

  test("AGENTS.md entra no system e sobrevive à compactação (CMP-8)", async () => {
    const { cwd, bodies, session, stop } = setup();
    writeFileSync(join(cwd, "AGENTS.md"), "REGRAS DO PROJETO");
    const chat = session();
    try {
      await chat.send("oi");
      expect(bodies[0]!.messages?.[0]?.content).toContain("REGRAS DO PROJETO");
      expect(bodies[0]!.messages?.[0]?.content).toContain("sys");

      await chat.compact();
      await chat.send("depois");
      const after = bodies.at(-1)!;
      expect(after.messages?.[0]?.content).toContain("REGRAS DO PROJETO");
    } finally {
      chat.close();
      stop();
    }
  });

  test("compact preserva pares tool call/result no pedido de resumo", async () => {
    const { bodies, session, stop } = setup({
      reply: (call) => call === 1 ? toolCall() : final("ok"),
    });
    const chat = session();
    try {
      await chat.send("use a tool");
      await chat.compact();
      const summary = bodies.at(-1)!;
      const assistantCall = summary.messages?.find((message) => (message as { tool_calls?: unknown[] }).tool_calls !== undefined);
      const toolResult = summary.messages?.find((message) => message.role === "tool");
      expect((assistantCall as { tool_calls?: unknown[] }).tool_calls).toHaveLength(1);
      expect((toolResult as { tool_call_id?: string }).tool_call_id).toBe("c1");
    } finally {
      chat.close();
      stop();
    }
  });

  test("quota bloqueia force sem resetar o breaker", async () => {
    const { cwd, session, stop } = setup({
      preset: "control", quota: { default: { dailyTokens: 30 } },
      reply: (call) => call === 1 ? toolCall() : final("ok"),
    });
    const chat = session();
    try {
      await chat.send("use a tool");
      // O send consumiu os 30 tokens do dia; force falha antes do reset.
      await expect(chat.compact(true)).rejects.toThrow(/quota/i);
      const audit = new Auditor(join(cwd, ".astro", "audit.jsonl")).readAll();
      expect(audit.some((event) => event.tipo === "compaction.manual")).toBe(false);
    } finally {
      chat.close();
      stop();
    }
  });

  test("default profile ignores a declared quota (#617)", async () => {
    const { session, stop } = setup({ preset: "default", quota: { default: { dailyTokens: 1 } } });
    const chat = session();
    try {
      const result = await chat.send("ola");
      expect(result.final).toBe("ok");
      expect(chat.quotaStatus()).toBeUndefined();
    } finally {
      chat.close();
      stop();
    }
  });
});

describe("AgentSession.permissionMode (#270)", () => {
  test("default ask; config permissions.mode vence; process.env ASTRO_PERMISSION_MODE vence tudo (D-24)", () => {
    const { configPath, session, stop } = setup();
    const savedEnv = process.env.ASTRO_PERMISSION_MODE;
    try {
      delete process.env.ASTRO_PERMISSION_MODE;
      expect(session().permissionMode()).toBe("ask"); // config sem permissions
      const raw = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
      writeFileSync(configPath, JSON.stringify({ ...raw, permissions: { mode: "allow-edits" } }));
      expect(session().permissionMode()).toBe("allow-edits");
      process.env.ASTRO_PERMISSION_MODE = "bypass";
      expect(session().permissionMode()).toBe("bypass");
      // RED da revisão: env injetado na sessao NAO pode mudar o modo exibido —
      // o run (app.ts) le so process.env, entao o indicador deve seguir o mesmo
      expect(session({ env: testEnv({ KEY: "k", ASTRO_PERMISSION_MODE: "ask" }) }).permissionMode()).toBe("bypass");
      delete process.env.ASTRO_PERMISSION_MODE;
      expect(session().permissionMode()).toBe("allow-edits");
    } finally {
      if (savedEnv === undefined) delete process.env.ASTRO_PERMISSION_MODE;
      else process.env.ASTRO_PERMISSION_MODE = savedEnv;
      stop();
    }
  });
});

describe("AgentSession.setPermissionMode (#271)", () => {
  test("troca o modo em runtime, audita mode.changed e o próximo run usa o modo novo", async () => {
    const { cwd, session, stop } = setup();
    const saved = process.env.ASTRO_PERMISSION_MODE;
    try {
      delete process.env.ASTRO_PERMISSION_MODE;
      const chat = session();
      expect(chat.permissionMode()).toBe("ask");
      await chat.send("antes");
      expect(chat.setPermissionMode("bypass")).toBe("bypass");
      expect(chat.permissionMode()).toBe("bypass");
      expect(() => chat.setPermissionMode("yolo" as PermissionMode)).toThrow(/invalid mode/);
      await chat.send("depois");
      chat.setPermissionMode("bypass"); // mesmo modo: não audita de novo
      const events = new Auditor(join(cwd, ".astro", "audit.jsonl")).readAll();
      const modes = events
        .filter((e) => e.tipo === "mode.changed")
        .map((e) => e.payload as { mode?: string; previous?: string });
      // runTask audita o modo de cada run (app.ts): ask no 1º turno, bypass no 2º
      expect(modes.filter((p) => p.previous === undefined).map((p) => p.mode)).toEqual(["ask", "bypass"]);
      // a sessão audita só a troca explícita
      expect(modes.filter((p) => p.previous !== undefined)).toEqual([{ previous: "ask", mode: "bypass" }]);
      chat.close();
      expect(() => chat.setPermissionMode("ask")).toThrow(/session closed/);
    } finally {
      if (saved === undefined) delete process.env.ASTRO_PERMISSION_MODE;
      else process.env.ASTRO_PERMISSION_MODE = saved;
      stop();
    }
  });
});

describe("AgentSession configSummary / savePermissionMode (#273)", () => {
  test("configSummary reflects the loaded config (no run = unlimited; only priced models enter the cost)", () => {
    const { configPath, session, stop } = setup();
    const saved = process.env.ASTRO_PERMISSION_MODE;
    try {
      delete process.env.ASTRO_PERMISSION_MODE;
      const chat = session();
      const summary = chat.configSummary();
      expect(summary.configPath).toBe(configPath);
      expect(summary.maxSteps).toBe(3); // agent.maxSteps do setup
      expect(summary.permissionMode).toBe("ask");
      // p/m1 and p/m2 have price in the setup; q/m2 has none and stays out
      expect(summary.costs).toEqual([
        { ref: "p/m1", inputPerM: 1, outputPerM: 1 },
        { ref: "p/m2", inputPerM: 1, outputPerM: 1 },
      ]);
      expect(summary.budget).toBe("no budget");
      chat.close();
    } finally {
      if (saved === undefined) delete process.env.ASTRO_PERMISSION_MODE;
      else process.env.ASTRO_PERMISSION_MODE = saved;
      stop();
    }
  });

  test("savePermissionMode recusa modo mais amplo que o teto global, sem gravar nem aplicar (#494)", () => {
    const home = mkdtempSync(join(tmpdir(), "astro-global-mode-"));
    writeFileSync(join(home, "config.json"), JSON.stringify({ permissions: { mode: "ask" } }));
    const { configPath, session, stop } = setup();
    const savedMode = process.env.ASTRO_PERMISSION_MODE;
    delete process.env.ASTRO_PERMISSION_MODE;
    try {
      const chat = session({ env: testEnv({ KEY: "k", ASTRO_HOME: home }) });
      const before = readFileSync(configPath, "utf8");
      expect(() => chat.savePermissionMode("bypass")).toThrow(/permissions\.mode.*wider than the global ceiling \(ask\)/);
      expect(readFileSync(configPath, "utf8")).toBe(before); // arquivo byte a byte intacto
      expect(chat.permissionMode()).toBe("ask"); // sessão inalterada
      chat.close();
    } finally {
      if (savedMode === undefined) delete process.env.ASTRO_PERMISSION_MODE;
      else process.env.ASTRO_PERMISSION_MODE = savedMode;
      stop();
    }
  });

  test("savePermissionMode resolve o home global com o mesmo merge do loader (#494)", () => {
    const home = mkdtempSync(join(tmpdir(), "astro-global-mode-"));
    writeFileSync(join(home, "config.json"), JSON.stringify({ permissions: { mode: "ask" } }));
    const { configPath, session, stop } = setup();
    const savedMode = process.env.ASTRO_PERMISSION_MODE;
    const savedHome = process.env.ASTRO_HOME;
    delete process.env.ASTRO_PERMISSION_MODE;
    process.env.ASTRO_HOME = home; // home no processo; env da sessão é parcial (sem ASTRO_HOME)
    try {
      const chat = session({ env: { KEY: "k" } });
      const before = readFileSync(configPath, "utf8");
      expect(() => chat.savePermissionMode("bypass")).toThrow(/wider than the global ceiling \(ask\)/);
      expect(readFileSync(configPath, "utf8")).toBe(before);
      chat.close();
    } finally {
      if (savedMode === undefined) delete process.env.ASTRO_PERMISSION_MODE;
      else process.env.ASTRO_PERMISSION_MODE = savedMode;
      if (savedHome === undefined) delete process.env.ASTRO_HOME;
      else process.env.ASTRO_HOME = savedHome;
      stop();
    }
  });

  test("savePermissionMode persiste modo mais restrito que o teto global (#494)", () => {
    const home = mkdtempSync(join(tmpdir(), "astro-global-mode-"));
    writeFileSync(join(home, "config.json"), JSON.stringify({ permissions: { mode: "bypass" } }));
    const { configPath, session, stop } = setup();
    const savedMode = process.env.ASTRO_PERMISSION_MODE;
    delete process.env.ASTRO_PERMISSION_MODE;
    try {
      const chat = session({ env: testEnv({ KEY: "k", ASTRO_HOME: home }) });
      expect(chat.savePermissionMode("allow-edits")).toBe("allow-edits");
      expect(loadConfig(configPath).permissions?.mode).toBe("allow-edits");
      expect(chat.permissionMode()).toBe("allow-edits");
      chat.close();
    } finally {
      if (savedMode === undefined) delete process.env.ASTRO_PERMISSION_MODE;
      else process.env.ASTRO_PERMISSION_MODE = savedMode;
      stop();
    }
  });

  test("savePermissionMode com --no-global-config não aplica teto global (#494)", () => {
    const home = mkdtempSync(join(tmpdir(), "astro-global-mode-"));
    writeFileSync(join(home, "config.json"), JSON.stringify({ permissions: { mode: "ask" } }));
    const { configPath, session, stop } = setup();
    const savedMode = process.env.ASTRO_PERMISSION_MODE;
    delete process.env.ASTRO_PERMISSION_MODE;
    try {
      const chat = session({ env: testEnv({ KEY: "k", ASTRO_HOME: home, ASTRO_NO_GLOBAL_CONFIG: "1" }) });
      expect(chat.savePermissionMode("bypass")).toBe("bypass");
      expect(loadConfig(configPath).permissions?.mode).toBe("bypass");
      chat.close();
    } finally {
      if (savedMode === undefined) delete process.env.ASTRO_PERMISSION_MODE;
      else process.env.ASTRO_PERMISSION_MODE = savedMode;
      stop();
    }
  });

  test("savePermissionMode persiste no arquivo, troca em runtime, audita e o próximo run usa o modo novo", async () => {
    const { cwd, configPath, session, stop } = setup();
    const saved = process.env.ASTRO_PERMISSION_MODE;
    try {
      delete process.env.ASTRO_PERMISSION_MODE;
      const chat = session();
      await chat.send("antes");
      expect(chat.savePermissionMode("allow-edits")).toBe("allow-edits");
      expect(loadConfig(configPath).permissions.mode).toBe("allow-edits"); // persistido no disco
      expect(chat.permissionMode()).toBe("allow-edits"); // runtime
      expect(() => chat.savePermissionMode("yolo" as PermissionMode)).toThrow(/invalid mode/);
      expect(loadConfig(configPath).permissions.mode).toBe("allow-edits"); // falha não altera o arquivo
      await chat.send("depois");
      const events = new Auditor(join(cwd, ".astro", "audit.jsonl")).readAll();
      const modes = events
        .filter((e) => e.tipo === "mode.changed")
        .map((e) => e.payload as { mode?: string; previous?: string });
      // a sessão audita só a troca explícita (com previous)
      expect(modes.filter((p) => p.previous !== undefined)).toEqual([{ previous: "ask", mode: "allow-edits" }]);
      // runTask audita o modo de cada run: ask no 1º turno, allow-edits no 2º
      expect(modes.filter((p) => p.previous === undefined).map((p) => p.mode)).toEqual(["ask", "allow-edits"]);
      chat.close();
      expect(() => chat.savePermissionMode("ask")).toThrow(/session closed/);
      expect(loadConfig(configPath).permissions.mode).toBe("allow-edits"); // sessão fechada não grava
    } finally {
      if (saved === undefined) delete process.env.ASTRO_PERMISSION_MODE;
      else process.env.ASTRO_PERMISSION_MODE = saved;
      stop();
    }
  });
});

describe("AgentSession.applyConfigEdits — /config edita e persiste (#558)", () => {
  // A API ainda não existe no RED: o cast mantém o typecheck limpo e o teste falha em runtime.
  type Editable = { applyConfigEdits?: (edits: Record<string, string>) => unknown };

  test("persists run.maxTurns and reloads the session summary", () => {
    const { configPath, session, stop } = setup();
    const saved = process.env.ASTRO_PERMISSION_MODE;
    try {
      delete process.env.ASTRO_PERMISSION_MODE;
      const chat = session();
      const before = readFileSync(configPath, "utf8");
      const editable = chat as unknown as Editable;
      expect(typeof editable.applyConfigEdits).toBe("function");
      editable.applyConfigEdits!({ preset: "control", "run.maxTurns": "1000" });
      expect(loadConfig(configPath).run?.maxTurns).toBe(1000);
      expect(loadConfigRaw(configPath).version).toBe("2.2.0");
      expect(chat.configSummary().knobs).toContainEqual({ key: "run.maxTurns", value: "1000" });
      expect(readFileSync(configPath, "utf8")).not.toBe(before);
      chat.close();
    } finally {
      if (saved === undefined) delete process.env.ASTRO_PERMISSION_MODE;
      else process.env.ASTRO_PERMISSION_MODE = saved;
      stop();
    }
  });

  test("valor inválido é rejeitado com mensagem not editable e o arquivo fica byte a byte intacto", () => {
    const { configPath, session, stop } = setup();
    const saved = process.env.ASTRO_PERMISSION_MODE;
    try {
      delete process.env.ASTRO_PERMISSION_MODE;
      const chat = session();
      const before = readFileSync(configPath, "utf8");
      const editable = chat as unknown as Editable;
      expect(typeof editable.applyConfigEdits).toBe("function");
      expect(() => editable.applyConfigEdits!({ "run.maxTurns": "abc" })).toThrow(/run\.maxTurns/);
      expect(() => editable.applyConfigEdits!({ "run.maxTurns": "600" })).toThrow(/run\.maxTurns/);
      expect(() => editable.applyConfigEdits!({ "chave.falsa": "1" })).toThrow(/not editable/);
      expect(readFileSync(configPath, "utf8")).toBe(before);
      expect(chat.configSummary().maxSteps).toBe(3);
      chat.close();
    } finally {
      if (saved === undefined) delete process.env.ASTRO_PERMISSION_MODE;
      else process.env.ASTRO_PERMISSION_MODE = saved;
      stop();
    }
  });

  test("Default leaves run.maxRoundsPerTurn read-only; permissions.mode remains editable", () => {
    const { configPath, session, stop } = setup();
    const raw = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
    raw.preset = "simple";
    writeFileSync(configPath, JSON.stringify(raw));
    const saved = process.env.ASTRO_PERMISSION_MODE;
    try {
      delete process.env.ASTRO_PERMISSION_MODE;
      const chat = session();
      const before = readFileSync(configPath, "utf8");
      const editable = chat as unknown as Editable;
      expect(typeof editable.applyConfigEdits).toBe("function");
      expect(() => editable.applyConfigEdits!({ "run.maxRoundsPerTurn": "100" })).toThrow(/"control"/);
      expect(readFileSync(configPath, "utf8")).toBe(before);
      editable.applyConfigEdits!({ "permissions.mode": "allow-edits" }); // modo segue editável no simple
      expect(loadConfig(configPath).permissions.mode).toBe("allow-edits");
      expect(chat.permissionMode()).toBe("allow-edits");
      chat.close();
    } finally {
      if (saved === undefined) delete process.env.ASTRO_PERMISSION_MODE;
      else process.env.ASTRO_PERMISSION_MODE = saved;
      stop();
    }
  });

  test("does not widen the global round ceiling (ADR-0029, #494/#558)", () => {
    const home = mkdtempSync(join(tmpdir(), "astro-global-steps-"));
    writeFileSync(join(home, "config.json"), JSON.stringify({ run: { maxRoundsPerTurn: 200 } }));
    const { configPath, session, stop } = setup();
    const raw = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
    raw.preset = "control";
    writeFileSync(configPath, JSON.stringify(raw));
    const saved = process.env.ASTRO_PERMISSION_MODE;
    try {
      delete process.env.ASTRO_PERMISSION_MODE;
      const chat = session({ env: testEnv({ KEY: "k", ASTRO_HOME: home }) });
      const before = readFileSync(configPath, "utf8");
      const editable = chat as unknown as Editable;
      expect(typeof editable.applyConfigEdits).toBe("function");
      expect(() => editable.applyConfigEdits!({ "run.maxRoundsPerTurn": "500" })).toThrow(/global step ceiling/);
      expect(readFileSync(configPath, "utf8")).toBe(before);
      expect(chat.configSummary().maxSteps).toBe(3);
      chat.close();
    } finally {
      if (saved === undefined) delete process.env.ASTRO_PERMISSION_MODE;
      else process.env.ASTRO_PERMISSION_MODE = saved;
      stop();
    }
  });
});

describe("AgentSession.revokeTrustedFolder (#267)", () => {
  test("remove do store, audita trust.revoked e é no-op quando ausente", () => {
    const { cwd, session, stop } = setup();
    const home = mkdtempSync(join(tmpdir(), "astro-trust-session-"));
    const folder = mkdtempSync(join(tmpdir(), "astro-trust-folder-"));
    try {
      const chat = session({ env: testEnv({ KEY: "k", ASTRO_HOME: home }) });
      const store = new TrustedFolders(trustStatePath({ ASTRO_HOME: home } as NodeJS.ProcessEnv));
      store.trust(folder);
      expect(chat.revokeTrustedFolder(folder)).toBe(true);
      expect(new TrustedFolders(trustStatePath({ ASTRO_HOME: home } as NodeJS.ProcessEnv)).isTrusted(folder)).toBe(false);
      expect(chat.revokeTrustedFolder(folder)).toBe(false); // ausente: no-op, sem audit duplicado
      const events = new Auditor(join(cwd, ".astro", "audit.jsonl")).readAll()
        .filter((event) => event.tipo === "trust.revoked");
      expect(events).toHaveLength(1);
      expect(events[0]!.payload).toEqual({ folder: canonicalFolder(folder) });
      chat.close();
      expect(() => chat.revokeTrustedFolder(folder)).toThrow(/session closed/);
    } finally {
      stop();
    }
  });
});

describe("AgentSession.quotaStatus (#64)", () => {
  test("sem quota na config devolve undefined", () => {
    const { session, stop } = setup();
    try {
      const chat = session();
      expect(chat.quotaStatus()).toBeUndefined();
      chat.close();
    } finally {
      stop();
    }
  });

  test("com quota do domínio ativo deriva uso e razão do ledger", async () => {
    const { session, stop } = setup({ preset: "control", quota: { default: { dailyTokens: 100 } } });
    try {
      const chat = session();
      expect(chat.quotaStatus()).toMatchObject({
        quotaDomain: "default", warnAt: 0.8, warning: false, exhausted: false,
        dailyTokens: { used: 0, limit: 100, ratio: 0 },
      });
      await chat.send("oi"); // 10 in + 5 out
      const after = chat.quotaStatus();
      expect(after?.dailyTokens?.used).toBe(15);
      expect(after?.dailyTokens?.ratio).toBeCloseTo(0.15);
      expect(after?.warning).toBe(false);
      expect(after?.exhausted).toBe(false);
      chat.close();
    } finally {
      stop();
    }
  });
});

describe("AgentSession session hooks (#367)", () => {
  test("emite onMessage/onToolResult na ordem do store para um turno com tool", async () => {
    const { session, stop } = setup({ reply: (call) => call === 1 ? toolCall() : final("pronto") });
    const events: string[] = [];
    const chat = session({
      onMessage: (event: { message: ChatMessage }) => events.push(`message:${event.message.role}`),
      onToolResult: (event: { name: string }) => events.push(`tool:${event.name}`),
    });
    try {
      await chat.send("use a tool");
      expect(events).toEqual(["message:user", "message:assistant", "tool:ghost", "message:assistant"]);
    } finally {
      chat.close();
      stop();
    }
  });

  test("emite a mensagem do turno e o nome da tool mesmo com compactação no meio do turno", async () => {
    let toolTurn = false;
    const { session, stop } = setup({
      context: 8192,
      compaction: { buffer: 4000 },
      reply: (call, body) => {
        if (body.messages?.[0]?.content?.includes("Summarize the history") === true) return final("resumo");
        if (call === 1) return final("x".repeat(24_000));
        if (!toolTurn) {
          toolTurn = true;
          return toolCall();
        }
        return final("pronto");
      },
    });
    const events: string[] = [];
    const chat = session({
      onMessage: (event: { message: ChatMessage }) => events.push(`message:${event.message.role}`),
      onToolResult: (event: { name: string }) => events.push(`tool:${event.name}`),
    });
    try {
      await chat.send("primeiro");
      events.length = 0;
      await chat.send("segundo");
      expect(events).toEqual(["message:user", "message:assistant", "tool:ghost", "message:assistant"]);
    } finally {
      chat.close();
      stop();
    }
  });

  test("onToolResult sanitiza toolCallId", async () => {
    const idSecret = ["sk", "-", "hook", "id", "123456789"].join("");
    const { session, stop } = setup({ reply: (call) => call === 1 ? toolCall(idSecret) : final("ok") });
    const seen: unknown[] = [];
    const chat = session({ onToolResult: (event: unknown) => seen.push(event) });
    try {
      await chat.send("use a tool");
      const json = JSON.stringify(seen);
      expect(json).not.toContain(idSecret);
      expect(json).toContain("[REDACTED]");
    } finally {
      chat.close();
      stop();
    }
  });

  test("hooks recebem payload sanitizado e sem imagens", async () => {
    const hookSecret = ["ghp", "_", "hook", "payload", "123456"].join("");
    const { session, stop } = setup({ reply: () => final(`eco ${hookSecret}`) });
    const seen: unknown[] = [];
    const chat = session({ onMessage: (event: unknown) => seen.push(event) });
    try {
      await chat.send(`prompt ${hookSecret}`);
      const json = JSON.stringify(seen);
      expect(json).not.toContain(hookSecret);
      expect(json).toContain("[REDACTED]");
    } finally {
      chat.close();
      stop();
    }
  });

  test("erro do observador não aborta o turno", async () => {
    const { session, stop } = setup({ reply: (call) => call === 1 ? toolCall() : final("ok") });
    let calls = 0;
    const chat = session({
      onMessage: () => { calls++; throw new Error("observer boom"); },
      onToolResult: () => { calls++; throw new Error("observer boom"); },
    });
    try {
      const result = await chat.send("oi");
      expect(result.final).toBe("ok");
      expect(calls).toBe(4); // user + assistant(tool call) + tool result + assistant final
      expect(chat.messages.map((message) => message.role)).toEqual(["system", "user", "assistant", "tool", "assistant"]);
    } finally {
      chat.close();
      stop();
    }
  });

  test("não emite hooks depois de abort ou close", async () => {
    const { session, stop } = setup();
    let emitted = 0;
    const chat = session({
      onMessage: () => emitted++,
      onToolResult: () => emitted++,
    });
    try {
      await chat.send("ok");
      expect(emitted).toBe(2); // controle positivo: user + assistant
      emitted = 0;

      const controller = new AbortController();
      controller.abort();
      await expect(chat.send("x", controller.signal)).rejects.toThrow();
      expect(emitted).toBe(0);

      chat.close();
      await expect(chat.send("y")).rejects.toThrow(/session closed/);
      expect(emitted).toBe(0);
    } finally {
      stop();
    }
  });
});

describe("AgentSession.budgetStatus (#63)", () => {
  test("sem budget na config devolve undefined", () => {
    const { session, stop } = setup();
    try {
      const chat = session();
      expect(chat.budgetStatus()).toBeUndefined();
      chat.close();
    } finally {
      stop();
    }
  });

  test("com budget day deriva o status do ledger (gasto do turno entra no gasto)", async () => {
    const { session, stop } = setup({ budget: { scope: "day", limitUsd: 5, warnAt: 0.8 } });
    try {
      const chat = session();
      expect(chat.budgetStatus()).toMatchObject({
        scope: "day", limitUsd: 5, warnAt: 0.8, spentUsd: 0, ratio: 0,
        warning: false, exhausted: false, ceilingHit: false, remainingUsd: 5,
      });
      await chat.send("oi"); // 10 in + 5 out a US$ 1/M = US$ 0.000015
      const after = chat.budgetStatus();
      expect(after?.spentUsd).toBeCloseTo(0.000015, 10);
      expect(after?.estimate).toBe("US$ 0.000015");
      expect(after?.remainingUsd).toBeCloseTo(5 - 0.000015, 10);
      expect(after?.exhausted).toBe(false);
      expect(after?.warning).toBe(false);
      chat.close();
    } finally {
      stop();
    }
  });
});

describe("PL-7 (#668): servedModels no TurnResult da sessão", () => {
  test("TurnResult mantém o model solicitado e expõe servedModels; reload não apaga o servido (PL-7)", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "astro-chat-pl7-"));
    const down = Bun.serve({ port: 0, fetch: async () => new Response("boom", { status: 500 }) });
    const up = Bun.serve({
      port: 0,
      fetch: async (req) => {
        if (req.headers.get("authorization") !== "Bearer k") return new Response("no auth", { status: 401 });
        return Response.json({ choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
      },
    });
    const configPath = join(cwd, "astro.config.json");
    const writeCfg = (withQ: boolean): void => writeFileSync(configPath, JSON.stringify({
      providers: {
        p: { kind: "openai-compat", baseUrl: `http://127.0.0.1:${down.port}/v1`, credentialRef: "KEY", priority: 1, ...(withQ ? { fallback: ["q"], maxRetries: 1, retryBackoffMs: 1 } : {}) },
        ...(withQ ? { q: { kind: "openai-compat", baseUrl: `http://127.0.0.1:${up.port}/v1`, credentialRef: "KEY", priority: 2 } } : {}),
      },
      models: [
        { provider: "p", id: "m1", tags: ["writing-code"], context: 8192 },
        ...(withQ ? [{ provider: "q", id: "m1", tags: ["writing-code"], context: 8192 }] : []),
      ],
      agent: { model: "p/m1", maxSteps: 3, tools: [] },
      paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
    }));
    writeCfg(true);
    const chat = new AgentSession({ configPath, cwd, env: testEnv({ KEY: "k" }), approveSwap: () => true, systemPrompt: "sys" });
    try {
      const result = await chat.send("oi");
      expect(result.final).toBe("ok");
      expect(result.model).toBe("p/m1"); // requested base model is unchanged
      expect(result.servedModels).toEqual(["q/m1"]); // RED on HEAD: servedModels missing
      // Frozen catalog: after a reload that drops q, the finished turn still
      // renders its served identity (validated against the turn snapshot).
      writeCfg(false);
      chat.reload();
      const line = statusLine(result);
      expect(line).toContain("[p/m1]");
      expect(line).toContain("q/m1"); // RED on HEAD: no served rendering
      expect(result.servedModels).toEqual(["q/m1"]);
    } finally {
      chat.close();
      down.stop(true);
      up.stop(true);
    }
  });
});
