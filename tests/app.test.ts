import { expect, spyOn, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

import { join } from "node:path";
import { Auditor, type AuditEvent } from "../src/audit";
import { maxRoundsMessage, runTask, type RunOptions } from "../src/core/app";
import { Registry } from "../src/core/registry";
import { Ledger } from "../src/ledger";
import { Metrics } from "../src/metrics";
import { TurnCredentialGuard } from "../src/providers/attempt";
import { saveCodexVault } from "../src/providers/codex-vault";
import { Vault, vaultPath } from "../src/vault";
import * as profiles from "../src/providers/profiles";
import { testEnv } from "./setup";
import { makeTmpDir } from "./tmp";

async function withMockProvider(handler: (call: number) => unknown, fn: (baseUrl: string) => Promise<void>) {
  let call = 0;
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      if (req.headers.get("authorization") !== "Bearer test-key") return new Response("no auth", { status: 401 });
      call++;
      return Response.json(handler(call));
    },
  });
  try {
    await fn(`http://127.0.0.1:${server.port}/v1`);
  } finally {
    server.stop(true);
  }
}

function writeConfig(dir: string, baseUrl: string): string {
  const path = join(dir, "astro.config.json");
  writeFileSync(path, JSON.stringify({
    providers: { mock: { kind: "openai-compat", baseUrl, credentialRef: "TEST_KEY" } },
    models: [{ provider: "mock", id: "mock-1", tags: ["writing-code", "tools"], context: 4096, price: { inputPerM: 1, outputPerM: 1, fonte: "teste", verificado: false } }],
    agent: { model: "mock/mock-1", maxSteps: 6, tools: ["write_file"] },
    paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
  }, null, 2));
  return path;
}

function frozenRuntime(configPath: string, cwd: string, env: Record<string, string | undefined>) {
  const effective = profiles.loadEffectiveConfig(configPath, { env });
  return {
    effective,
    registry: new Registry(effective.config),
    audit: new Auditor(join(cwd, ".astro", "audit.jsonl")),
    ledger: new Ledger(join(cwd, ".astro", "ledger.jsonl")),
    credentialGuard: new TurnCredentialGuard(),
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function tokenLines(metrics: Metrics): string[] {
  return metrics.render().split("\n").filter((line) => line.startsWith("astro_tokens_total{"));
}

test("happy path: tarefa com tool roda ponta a ponta", async () => {
  await withMockProvider(
    (call) => call === 1
      ? { choices: [{ message: { content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "write_file", arguments: JSON.stringify({ path: "hello.txt", content: "oi" }) } }] } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }
      : { choices: [{ message: { content: "criei hello.txt" } }], usage: { prompt_tokens: 20, completion_tokens: 8 } },
    async (baseUrl) => {
      const dir = makeTmpDir("astro-app-");
      const report = await runTask({ approveTool: () => true, configPath: writeConfig(dir, baseUrl), task: "crie hello.txt", cwd: dir, env: testEnv({ TEST_KEY: "test-key" }) });
      expect(report.final).toBe("criei hello.txt");
      expect(report.tokensIn).toBe(30);
      expect(report.costUsd).toBeCloseTo(30 / 1e6 + 13 / 1e6, 10);
      expect(readFileSync(join(dir, "hello.txt"), "utf8")).toBe("oi");
      const audit = readFileSync(join(dir, ".astro", "audit.jsonl"), "utf8");
      expect(audit).toContain("run.started");
      expect(audit).toContain("credential.acquired");
      expect(audit).toContain("provider.attempt");
      expect(audit).toContain("tool.call");
      expect(audit).toContain("run.completed");
      expect(audit).not.toContain("test-key");
    },
  );
});

test("chave ausente → mensagem clara e sem valor", async () => {
  const dir = makeTmpDir("astro-app-");
  const err = (await runTask({ approveTool: () => true, configPath: writeConfig(dir, "http://127.0.0.1:1/v1"), task: "x", cwd: dir, env: testEnv({}) }).catch((e) => e as Error)) as Error;
  expect(String(err.message)).toContain("TEST_KEY");
});

test("tool desconhecida na config → erro claro", async () => {
  const dir = makeTmpDir("astro-app-");
  const cfgPath = writeConfig(dir, "http://127.0.0.1:1/v1");
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  cfg.agent.tools = ["ghost"];
  writeFileSync(cfgPath, JSON.stringify(cfg));
  const err = (await runTask({ approveTool: () => true, configPath: cfgPath, task: "x", cwd: dir, env: testEnv({ TEST_KEY: "k" }) }).catch((e) => e as Error)) as Error;
  expect(String(err.message)).toContain("ghost");
});

test("agent com profile: startup resolve o modelo da pool (F-29)", async () => {
  const requested: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const body = (await req.json()) as { model?: string };
      requested.push(body.model ?? "");
      return Response.json({ choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
    },
  });
  try {
    const dir = makeTmpDir("astro-app-");
    const cfgPath = join(dir, "astro.config.json");
    writeFileSync(cfgPath, JSON.stringify({
      providers: { mock: { kind: "openai-compat", baseUrl: `http://127.0.0.1:${server.port}/v1`, credentialRef: "TEST_KEY" } },
      models: [
        { provider: "mock", id: "mock-1", tags: ["writing-code"], context: 4096 },
        { provider: "mock", id: "mock-2", tags: ["writing-code"], context: 4096 },
      ],
      modelPool: { pro: { model: "mock/mock-2" } },
      agent: { profile: "pro", maxSteps: 2, tools: [] },
      paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
    }));
    const report = await runTask({ approveTool: () => true, configPath: cfgPath, task: "x", cwd: dir, env: testEnv({ TEST_KEY: "test-key" }) });
    expect(report.final).toBe("ok");
    expect(requested).toEqual(["mock-2"]); // profile substitui o model direto no startup
  } finally {
    server.stop(true);
  }
});

/** Config com provider mock que nunca responde final (sempre pede tool call). */
async function limitMessage(over: Record<string, unknown>): Promise<string> {
  let call = 0;
  const server = Bun.serve({
    port: 0,
    fetch: async () => {
      call++;
      return Response.json({ choices: [{ message: { content: "", tool_calls: [{ id: `c${call}`, type: "function",
        function: { name: "write_file", arguments: JSON.stringify({ path: "a.txt", content: "x" }) } }] } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 } });
    },
  });
  try {
    const dir = makeTmpDir("astro-app-limit-");
    const configPath = join(dir, "astro.config.json");
    writeFileSync(configPath, JSON.stringify({
      providers: { mock: { kind: "openai-compat", baseUrl: `http://127.0.0.1:${server.port}/v1`, credentialRef: "TEST_KEY" } },
      models: [{ provider: "mock", id: "mock-1", tags: ["writing-code", "tools"], context: 4096 }],
      agent: { model: "mock/mock-1", maxSteps: 1, tools: ["write_file"] },
      paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
      ...over,
    }));
    const err = (await runTask({ approveTool: () => true, configPath, task: "x", cwd: dir, env: testEnv({ TEST_KEY: "test-key" }) })
      .catch((e) => e as Error)) as Error;
    return String(err.message);
  } finally {
    server.stop(true);
  }
}

test("round limit names the limit, the value and the setting (#473)", async () => {
  const message = await limitMessage({});
  expect(message).toMatch(/reached 1 rounds/);
  expect(message).toContain('limit "run.maxRoundsPerTurn" = 1');
  expect(message).toContain('raise it in /config');
});

test("P0: a mensagem nomeia run.maxRoundsPerTurn, o teto do turno", () => {
  const config = {
    preset: "control" as const,
    agent: { model: "p/m", maxSteps: 1000, tools: [] as string[] },
  };
  const message = maxRoundsMessage(config, { limit: 1000, rounds: 1000 });
  expect(message).toContain('limit "run.maxRoundsPerTurn" = 1000');
  expect(message).toContain('raise it in /config');
  expect(message).not.toContain("run.maxTurns");
});

test("P0: unlimited stop cites the physical cap, not a declared value", () => {
  const config = {
    preset: "control" as const,
    agent: { model: "p/m", maxSteps: 500, tools: [] as string[] },
    run: { maxTurns: 500 as const, maxRoundsPerTurn: "unlimited" as const },
  };
  const plain = maxRoundsMessage(config, { limit: 100_000, rounds: 100_000 });
  expect(plain).toContain("physical cap of 100000");
  expect(plain).toContain("unlimited");
  const cut = maxRoundsMessage(config, { limit: 50_000, rounds: 50_000, budgetCut: true });
  expect(cut).toContain("lowered to 50000");
  expect(cut).not.toContain("= 500 lowered");
});

test("P0: agente nomeado nomeia agents.<nome>.maxSteps", () => {
  const config = { preset: "control" as const, agent: { model: "p/m", maxSteps: 10, tools: [] as string[] } };
  expect(maxRoundsMessage(config, { limit: 4, rounds: 4, agentName: "coder" }))
    .toContain('limit "agents.coder.maxSteps" = 4');
});

test("P0: the declared ceiling comes from run.maxRoundsPerTurn, not the legacy alias", () => {
  const config = {
    preset: "control" as const,
    agent: { model: "p/m", maxSteps: 500, tools: [] as string[] },
    run: { maxTurns: 500 as const, maxRoundsPerTurn: 4 as const },
  };
  const message = maxRoundsMessage(config, { limit: 4, rounds: 4 });
  expect(message).toContain('limit "run.maxRoundsPerTurn" = 4');
  expect(message).not.toContain("lowered");
  expect(message).not.toContain("agent.maxSteps");
});

test("P0: mensagem separa o limite declarado do teto efetivo cortado pelo budget", () => {
  const config = {
    preset: "control" as const,
    agent: { model: "p/m", maxSteps: 500, tools: [] as string[] },
    run: { maxTurns: 500 as const, maxRoundsPerTurn: 4 as const },
  };
  const message = maxRoundsMessage(config, { limit: 3, rounds: 3, budgetCut: true });
  expect(message).toContain('limit "run.maxRoundsPerTurn" = 4');
  expect(message).toContain("lowered to 3");
  expect(message).toContain("raise the budget");
});

test("runTask uses an injected runtime", async () => {
  await withMockProvider(
    () => ({ choices: [{ message: { content: "injected" } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }),
    async (baseUrl) => {
      const dir = makeTmpDir("astro-app-runtime-");
      const configPath = writeConfig(dir, baseUrl);
      const env = testEnv({ TEST_KEY: "test-key" });
      const effective = profiles.loadEffectiveConfig(configPath, { env });
      const runtime = {
        effective,
        registry: new Registry(effective.config),
        audit: new Auditor(join(dir, ".astro", "audit.jsonl")),
        ledger: new Ledger(join(dir, ".astro", "ledger.jsonl")),
        credentialGuard: new TurnCredentialGuard(),
      };
      const loader = spyOn(profiles, "loadEffectiveConfig");
      try {
        const report = await runTask({
          runtime,
          approveTool: () => true,
          task: "x",
          cwd: dir,
          env,
        } as unknown as RunOptions);
        expect(loader).not.toHaveBeenCalled();
        expect(report.final).toBe("injected");
        expect(runtime.ledger.readAll()).toHaveLength(1);
        expect(runtime.audit.readAll().some((event) => event.tipo === "run.completed")).toBe(true);
      } finally {
        loader.mockRestore();
      }
    },
  );
});

test("frozen runtime keeps audit webhook fan-out", async () => {
  await withMockProvider(
    () => ({ choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }),
    async (baseUrl) => {
      const received: AuditEvent[] = [];
      let complete!: () => void;
      const completed = new Promise<void>((resolve) => { complete = resolve; });
      const webhook = Bun.serve({
        port: 0,
        async fetch(req): Promise<Response> {
          const event = JSON.parse(await req.text()) as AuditEvent;
          received.push(event);
          if (event.tipo === "run.completed") complete();
          return Response.json({});
        },
      });
      try {
        const dir = makeTmpDir("astro-app-runtime-webhook-");
        const configPath = writeConfig(dir, baseUrl);
        const raw = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
        raw.team = { auditWebhook: `http://127.0.0.1:${webhook.port}/audit` };
        writeFileSync(configPath, JSON.stringify(raw));
        const env = testEnv({ TEST_KEY: "test-key" });
        const runtime = frozenRuntime(configPath, dir, env);

        const report = await runTask({ runtime, task: "x", cwd: dir, env });
        expect(report.final).toBe("ok");
        await Promise.race([completed, new Promise<void>((resolve) => setTimeout(resolve, 250))]);
        expect(received.map((event) => event.tipo)).toContain("run.completed");
      } finally {
        webhook.stop(true);
      }
    },
  );
});

test("frozen runtime keeps ledger metrics fan-out", async () => {
  await withMockProvider(
    () => ({ choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }),
    async (baseUrl) => {
      const dir = makeTmpDir("astro-app-runtime-metrics-");
      const configPath = writeConfig(dir, baseUrl);
      const env = testEnv({ TEST_KEY: "test-key" });
      const runtime = frozenRuntime(configPath, dir, env);
      const metrics = new Metrics();

      const report = await runTask({ runtime, task: "x", cwd: dir, env, metrics });
      expect(report.final).toBe("ok");
      const rendered = metrics.render();
      expect(rendered).toContain('astro_tokens_total{direction="in",model="mock-1",provider="mock"} 10');
      expect(rendered).toContain('astro_tokens_total{direction="out",model="mock-1",provider="mock"} 5');
    },
  );
});

test("overlapping frozen runs isolate fan-out and restore shared methods", async () => {
  const aStarted = deferred();
  const bStarted = deferred();
  const releaseA = deferred();
  const releaseB = deferred();
  let providerCalls = 0;
  const server = Bun.serve({
    port: 0,
    fetch: async () => {
      const isA = ++providerCalls === 1;
      (isA ? aStarted : bStarted).resolve();
      await (isA ? releaseA : releaseB).promise;
      return Response.json({
        choices: [{ message: { content: isA ? "A" : "B" } }],
        usage: { prompt_tokens: isA ? 10 : 20, completion_tokens: isA ? 5 : 7 },
      });
    },
  });
  const originalFetch = globalThis.fetch;
  const runs: Promise<unknown>[] = [];
  try {
    const dir = makeTmpDir("astro-app-runtime-overlap-");
    const configPath = writeConfig(dir, `http://127.0.0.1:${server.port}/v1`);
    const webhookUrl = "https://audit.test/events";
    const raw = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
    raw.team = { auditWebhook: webhookUrl };
    writeFileSync(configPath, JSON.stringify(raw));
    const env = testEnv({ TEST_KEY: "test-key" });
    const runtime = frozenRuntime(configPath, dir, env);
    const originalAppend = runtime.audit.append;
    const originalRecord = runtime.ledger.record;
    const received: AuditEvent[] = [];
    globalThis.fetch = Object.assign(
      async (input: Parameters<typeof fetch>[0], init: Parameters<typeof fetch>[1]) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url === webhookUrl) {
          received.push(JSON.parse(String(init?.body)) as AuditEvent);
          return Response.json({});
        }
        return originalFetch(input, init);
      },
      { preconnect: originalFetch.preconnect },
    );
    const metricsA = new Metrics();
    const metricsB = new Metrics();

    const runA = runTask({ runtime, runId: "run-a", task: "A", cwd: dir, env, metrics: metricsA });
    runs.push(runA);
    await aStarted.promise;
    const runB = runTask({ runtime, runId: "run-b", task: "B", cwd: dir, env, metrics: metricsB });
    runs.push(runB);
    await bStarted.promise;
    releaseA.resolve();
    const reportA = await runA;
    releaseB.resolve();
    const reportB = await runB;
    expect(reportA.final).toBe("A");
    expect(reportB.final).toBe("B");

    runtime.audit.append({ run: "post", agent: "default", tipo: "test.post", payload: {} });
    runtime.ledger.record({
      run: "post", agent: "default", provider: "mock", model: "mock-1", quotaDomain: "default", tokensIn: 1, tokensOut: 1,
    }, runtime.registry.require("mock/mock-1").price);
    const auditSeqs = (run: string): number[] => runtime.audit.readAll().filter((event) => event.run === run).map((event) => event.seq);
    const deliveredSeqs = (run: string): number[] => received.filter((event) => event.run === run).map((event) => event.seq);
    expect({
      aDelivery: deliveredSeqs("run-a"),
      bDelivery: deliveredSeqs("run-b"),
      aMetrics: tokenLines(metricsA),
      bMetrics: tokenLines(metricsB),
      appendRestored: runtime.audit.append === originalAppend,
      recordRestored: runtime.ledger.record === originalRecord,
      postWebhook: deliveredSeqs("post").length,
      providerCalls,
    }).toEqual({
      aDelivery: auditSeqs("run-a"),
      bDelivery: auditSeqs("run-b"),
      aMetrics: [
        'astro_tokens_total{direction="in",model="mock-1",provider="mock"} 10',
        'astro_tokens_total{direction="out",model="mock-1",provider="mock"} 5',
      ],
      bMetrics: [
        'astro_tokens_total{direction="in",model="mock-1",provider="mock"} 20',
        'astro_tokens_total{direction="out",model="mock-1",provider="mock"} 7',
      ],
      appendRestored: true,
      recordRestored: true,
      postWebhook: 0,
      providerCalls: 2,
    });
  } finally {
    releaseA.resolve();
    releaseB.resolve();
    await Promise.allSettled(runs);
    globalThis.fetch = originalFetch;
    server.stop(true);
  }
});

test("frozen runtime persists an always shell approval to approvalConfigPath", async () => {
  await withMockProvider(
    (call) => call === 1
      ? { choices: [{ message: { content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "run_command", arguments: JSON.stringify({ command: "echo ok" }) } }] } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }
      : { choices: [{ message: { content: "approved" } }], usage: { prompt_tokens: 5, completion_tokens: 2 } },
    async (baseUrl) => {
      const dir = makeTmpDir("astro-app-runtime-approval-");
      const configPath = writeConfig(dir, baseUrl);
      const raw = JSON.parse(readFileSync(configPath, "utf8")) as {
        agent: { tools: string[] };
        shell?: unknown;
      };
      raw.agent.tools = ["run_command"];
      raw.shell = { rules: [{ match: "*", effect: "ask" }] };
      writeFileSync(configPath, JSON.stringify(raw));
      const env = testEnv({ TEST_KEY: "test-key" });
      const runtime = frozenRuntime(configPath, dir, env);

      const report = await runTask({
        runtime,
        approvalConfigPath: configPath,
        approveTool: () => "always",
        task: "x",
        cwd: dir,
        env,
      });
      expect(report.final).toBe("approved");
      const saved = JSON.parse(readFileSync(configPath, "utf8")) as { shell?: { approvals?: unknown } };
      expect(saved.shell?.approvals).toEqual([{ match: "echo *", effect: "allow" }]);
    },
  );
});

test("runTask loads effective config once for direct run and resume", async () => {
  await withMockProvider(
    () => ({ choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }),
    async (baseUrl) => {
      const dir = makeTmpDir("astro-app-loads-");
      const configPath = writeConfig(dir, baseUrl);
      const env = testEnv({ TEST_KEY: "test-key" });
      const loader = spyOn(profiles, "loadEffectiveConfig");
      try {
        await runTask({
          configPath,
          task: "x",
          cwd: dir,
          env,
          provider: "mock",
          ignoreStoredSelection: true,
        });
        expect(loader).toHaveBeenCalledTimes(1);
        expect(loader).toHaveBeenCalledWith(configPath, {
          env,
          provider: "mock",
          ignoreStoredSelection: true,
        });

        loader.mockClear();
        await expect(runTask({
          configPath,
          task: "continue",
          cwd: dir,
          env,
          provider: "mock",
          resume: "missing-run",
        })).rejects.toBeDefined();
        expect(loader).toHaveBeenCalledTimes(1);
        expect(loader).toHaveBeenCalledWith(configPath, {
          env,
          provider: "mock",
          ignoreStoredSelection: true,
        });
      } finally {
        loader.mockRestore();
      }
    },
  );
});

const delegatedReferenceCases = [
  {
    name: "missing model",
    worker: { model: "q/ghost" },
    expected: { kind: "model", pointer: "/agents/worker/model", displayRef: "q/ghost", reason: "missing" },
  },
  {
    name: "missing routing target",
    worker: { model: "q/m1", modelRouting: { strongModel: "q/ghost" } },
    expected: { kind: "model", pointer: "/agents/worker/modelRouting/strongModel", displayRef: "q/ghost", reason: "missing" },
  },
  {
    name: "missing pool target",
    worker: { profile: "heavy" },
    modelPool: { heavy: { model: "q/ghost" } },
    expected: { kind: "model", pointer: "/modelPool/heavy/model", displayRef: "q/ghost", reason: "missing" },
  },
  {
    name: "missing provider",
    worker: { model: "ghost/m1" },
    models: [{ provider: "ghost", id: "m1", tags: ["writing-code"], context: 8192 }],
    expected: { kind: "provider", pointer: "/models/2/provider", displayRef: "ghost", reason: "missing" },
  },
  {
    name: "missing credential",
    worker: { model: "q/m1" },
    credentialRef: "DELEGATED_MISSING",
    expected: { kind: "credential", pointer: "/providers/q/credentialRef", displayRef: "DELEGATED_MISSING", reason: "missing" },
  },
] as const;

for (const current of delegatedReferenceCases) {
  test(`delegated worker ${current.name} fails closed before its provider request`, async () => {
    const cwd = makeTmpDir("astro-delegated-reference-");
    const requests: string[] = [];
    let plannerCalls = 0;
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = await req.json() as { messages: Array<{ role: string; content: string }> };
        const system = body.messages[0]?.content ?? "";
        requests.push(system);
        if (system === "planner" && plannerCalls++ === 0) {
          return Response.json({
            choices: [{
              message: {
                content: "",
                tool_calls: [{
                  id: "delegate-worker", type: "function",
                  function: { name: "task", arguments: JSON.stringify({ agent: "worker", prompt: "work" }) },
                }],
              },
            }],
            usage: { prompt_tokens: 1, completion_tokens: 1 },
          });
        }
        return Response.json({
          choices: [{ message: { content: "unexpected" } }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        });
      },
    });
    const configPath = join(cwd, "astro.config.json");
    writeFileSync(configPath, JSON.stringify({
      providers: {
        p: { kind: "openai-compat", baseUrl: `http://127.0.0.1:${server.port}/v1`, credentialRef: "P_KEY" },
        q: {
          kind: "openai-compat",
          baseUrl: `http://127.0.0.1:${server.port}/v1`,
          credentialRef: "credentialRef" in current ? current.credentialRef : "Q_KEY",
        },
      },
      models: [
        { provider: "p", id: "m1", tags: ["writing-code"], context: 8192 },
        { provider: "q", id: "m1", tags: ["writing-code"], context: 8192 },
        ...("models" in current ? current.models : []),
      ],
      agent: { model: "p/m1", maxSteps: 3, tools: ["task"], entryAgent: "plan" },
      agents: {
        plan: { model: "p/m1", maxSteps: 2, tools: ["task"], systemPrompt: "planner" },
        worker: { maxSteps: 1, tools: [], systemPrompt: "worker", ...current.worker },
      },
      ...("modelPool" in current ? { modelPool: current.modelPool } : {}),
      spawn: { parallel: true },
      paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
    }));
    try {
      let error: unknown;
      try {
        await runTask({
          configPath, cwd, task: "delegate", env: testEnv({ P_KEY: "p", Q_KEY: "q" }),
          permissionMode: "bypass", approveTool: () => true,
        });
      } catch (caught) {
        error = caught;
      }
      expect(error).toMatchObject({
        name: "BrokenReferenceError",
        code: "broken_reference",
        ...current.expected,
        actions: ["restore", "switch", "migrate"],
      });
      expect(requests).toEqual(["planner"]);
    } finally {
      server.stop(true);
    }
  });
}

async function expectDelegatedInheritedModel(selection: "flag" | "store"): Promise<void> {
  const cwd = makeTmpDir("astro-delegated-inheritance-");
  const home = join(cwd, "home");
  mkdirSync(home, { recursive: true });
  const requests: Array<{ system: string; model: string }> = [];
  let plannerCalls = 0;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = await req.json() as { model?: string; messages: Array<{ role: string; content: string }> };
      const system = body.messages[0]?.content ?? "";
      requests.push({ system, model: body.model ?? "" });
      if (system === "planner" && plannerCalls++ === 0) {
        return Response.json({
          choices: [{
            message: {
              content: "",
              tool_calls: [{
                id: "delegate-inherited", type: "function",
                function: { name: "task", arguments: JSON.stringify({ agent: "worker", prompt: "work" }) },
              }],
            },
          }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        });
      }
      return Response.json({
        choices: [{ message: { content: system === "worker" ? "worker-final" : "parent-final" } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      });
    },
  });
  const configPath = join(cwd, "astro.config.json");
  const providers: Record<string, unknown> = {
    p: { kind: "openai-compat", baseUrl: `http://127.0.0.1:${server.port}/v1`, credentialRef: "P_KEY" },
  };
  const models: Array<Record<string, unknown>> = [];
  if (selection === "flag") {
    providers.q = { kind: "openai-compat", baseUrl: `http://127.0.0.1:${server.port}/v1`, credentialRef: "Q_KEY" };
    models.push({ provider: "q", id: "m1", tags: ["writing-code"], context: 8192 });
  } else {
    writeFileSync(join(home, "config.json"), JSON.stringify({
      activeProfileId: "q",
      providers: { q: { kind: "openai-compat", baseUrl: `http://127.0.0.1:${server.port}/v1`, credentialRef: "Q_KEY" } },
      models: [{ provider: "q", id: "m1", tags: ["writing-code"], context: 8192 }],
    }));
  }
  writeFileSync(configPath, JSON.stringify({
    providers,
    models,
    agent: { model: "p/m1", maxSteps: 3, tools: ["task"], entryAgent: "plan" },
    agents: {
      plan: { maxSteps: 2, tools: ["task"], systemPrompt: "planner" },
      worker: { maxSteps: 1, tools: [], systemPrompt: "worker" },
    },
    spawn: { parallel: true },
    paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
  }));
  try {
    const result = await runTask({
      configPath,
      cwd,
      task: "delegate",
      env: testEnv({ ASTRO_HOME: home, P_KEY: "p", Q_KEY: "q" }),
      ...(selection === "flag" ? { provider: "q" } : {}),
      permissionMode: "bypass",
      approveTool: () => true,
    });
    expect(result.final).toBe("parent-final");
    expect(requests.map((request) => request.system)).toEqual(["planner", "worker", "planner"]);
    expect(requests.map((request) => request.model)).toEqual(["m1", "m1", "m1"]);
  } finally {
    server.stop(true);
  }
}

test("delegated worker inherits provider-flag effective model", async () => {
  await expectDelegatedInheritedModel("flag");
});

test("delegated worker inherits stored-selection effective model", async () => {
  await expectDelegatedInheritedModel("store");
});

test("RunReport mantém o model solicitado e expõe servedModels de quem atendeu (PL-7)", async () => {
  const down = Bun.serve({ port: 0, fetch: async () => new Response("boom", { status: 500 }) });
  const up = Bun.serve({
    port: 0,
    fetch: async (req) => {
      if (req.headers.get("authorization") !== "Bearer test-key") return new Response("no auth", { status: 401 });
      return Response.json({ choices: [{ message: { content: "veio do B" } }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
    },
  });
  try {
    const dir = makeTmpDir("astro-app-pl7-");
    const cfgPath = join(dir, "astro.config.json");
    writeFileSync(cfgPath, JSON.stringify({
      providers: {
        mocka: { kind: "openai-compat", baseUrl: `http://127.0.0.1:${down.port}/v1`, credentialRef: "KEY_A", priority: 1, fallback: ["mockb"], maxRetries: 1, retryBackoffMs: 1 },
        mockb: { kind: "openai-compat", baseUrl: `http://127.0.0.1:${up.port}/v1`, credentialRef: "KEY_B", priority: 2 },
      },
      models: [
        { provider: "mocka", id: "m1", tags: ["writing-code"], context: 4096 },
        { provider: "mockb", id: "m1", tags: ["writing-code"], context: 4096 },
      ],
      agent: { model: "mocka/m1", maxSteps: 2, tools: [] },
      paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
    }));
    const report = await runTask({ approveSwap: () => true, configPath: cfgPath, task: "x", cwd: dir, env: testEnv({ KEY_A: "test-key", KEY_B: "test-key" }) });
    expect(report.final).toBe("veio do B");
    expect(report.model).toBe("mocka/m1"); // requested base model is unchanged
    expect(report.servedModels).toEqual(["mockb/m1"]); // RED on HEAD: servedModels missing
  } finally {
    down.stop(true);
    up.stop(true);
  }
});

test("a vault-only Codex install passes the run preflight", async () => {
  const cwd = makeTmpDir("astro-preflight-vault-cwd-");
  const home = makeTmpDir("astro-preflight-vault-home-");
  const jwt = ["e30", Buffer.from(JSON.stringify({ exp: 4102444800 })).toString("base64url"), "sig"].join(".");
  const env = testEnv({ ASTRO_HOME: home });
  saveCodexVault(new Vault(vaultPath(env)), {
    accessToken: jwt,
    refreshToken: "refresh",
    accountId: "acct_preflight",
    expiresAt: 4102444800,
  });
  // A loopback mock keeps the test hermetic: the turn reaches the endpoint and the
  // 401 comes back as auth, proving the preflight accepted the vault grant.
  let hits = 0;
  const server = Bun.serve({ port: 0, fetch: () => { hits++; return new Response("nope", { status: 401 }); } });
  try {
    const configPath = join(cwd, "astro.config.json");
    writeFileSync(configPath, JSON.stringify({
      providers: {
        codex: {
          kind: "codex-oauth",
          credentialsPath: join(home, "missing-auth.json"),
          baseUrl: `http://127.0.0.1:${server.port}`,
        },
      },
      models: [{ provider: "codex", id: "gpt-6.2-astra", tags: ["writing-code"], context: 8192 }],
      agent: { model: "codex/gpt-6.2-astra", maxSteps: 1, tools: [] },
      paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
    }));

    let error: unknown;
    try {
      await runTask({
        configPath, cwd, task: "oi", env,
        permissionMode: "bypass", approveTool: () => true,
      });
    } catch (caught) {
      error = caught;
    }

    // the request reached the mock and failed as auth, never as a broken reference
    expect(error).toBeInstanceOf(Error);
    expect(hits).toBe(1);
    expect((error as { code?: string }).code).not.toBe("broken_reference");
    expect((error as { errClass?: string }).errClass).toBe("auth");
    expect((error as { status?: number }).status).toBe(401);
  } finally {
    server.stop(true);
  }
});

test("credential.acquired names the vault grant, not the fallback file", async () => {
  const cwd = makeTmpDir("astro-acquired-ref-cwd-");
  const home = makeTmpDir("astro-acquired-ref-home-");
  const jwt = ["e30", Buffer.from(JSON.stringify({ exp: 4102444800 })).toString("base64url"), "sig"].join(".");
  const env = testEnv({ ASTRO_HOME: home });
  const vault = new Vault(vaultPath(env));
  saveCodexVault(vault, {
    accessToken: jwt,
    refreshToken: "refresh",
    accountId: "acct_audit",
    expiresAt: 4102444800,
  });
  const grantId = vault.list()[0]!.id;
  const server = Bun.serve({ port: 0, fetch: () => new Response("nope", { status: 401 }) });
  try {
    const configPath = join(cwd, "astro.config.json");
    writeFileSync(configPath, JSON.stringify({
      providers: {
        codex: {
          kind: "codex-oauth",
          credentialsPath: join(home, "missing-auth.json"),
          baseUrl: `http://127.0.0.1:${server.port}`,
        },
      },
      models: [{ provider: "codex", id: "gpt-6.2-astra", tags: ["writing-code"], context: 8192 }],
      agent: { model: "codex/gpt-6.2-astra", maxSteps: 1, tools: [] },
      paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
    }));

    // The turn fails at the mock (401); the audit is written before the request.
    await runTask({ configPath, cwd, task: "oi", env, permissionMode: "bypass", approveTool: () => true })
      .catch(() => undefined);

    const events = readFileSync(join(cwd, ".astro", "audit.jsonl"), "utf8")
      .trim().split("\n").map((line) => JSON.parse(line) as AuditEvent);
    const acquired = events.find((event) => event.tipo === "credential.acquired");
    const payload = acquired?.payload as { credentialRef?: string; sourceRef?: string } | undefined;
    // The account identity stays the path: the lock, the ledger and the audit join
    // on `credentialRef` (PL-3).
    expect(payload?.credentialRef).toBe(join(home, "missing-auth.json"));
    // The source that actually serves the turn is reported next to it, and ADR-0043
    // makes that the vault grant — pinned to the exact entry, never a path the login
    // did not write.
    expect(payload?.sourceRef).toBe(`vault:${grantId}`);
  } finally {
    server.stop(true);
  }
});

test("a provider whose source lookup throws still acquires the credential", async () => {
  const dir = makeTmpDir("astro-source-throws-");
  const pluginPath = join(dir, "throw-plugin.ts");
  writeFileSync(pluginPath, `
export function definePlugin() {
  return { name: "thrower", tools: [], providers: [{ kind: "thrower", create() {
    return {
      async complete() { return { content: "ok", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } }; },
      credentialSourceRef() {
        globalThis.__astroSourceLookups = (globalThis.__astroSourceLookups ?? 0) + 1;
        throw new Error("boom");
      },
    };
  }}]};
}`);
  const configPath = join(dir, "astro.config.json");
  writeFileSync(configPath, JSON.stringify({
    providers: { t: { kind: "thrower" } },
    models: [{ provider: "t", id: "m1", tags: ["writing-code"], context: 8192 }],
    agent: { model: "t/m1", maxSteps: 1, tools: [] },
    paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
    plugins: [pluginPath],
  }));

  // The audit is not the place to fail a run (I-04): a plugin that cannot name
  // its source loses the field, not the turn.
  (globalThis as { __astroSourceLookups?: number }).__astroSourceLookups = 0;
  const report = await runTask({ configPath, cwd: dir, task: "x", env: testEnv({}), trustAsk: () => true });
  expect(report.final).toBe("ok");
  // The contract is consulted for any provider: the field is omitted because the
  // lookup threw, not because the kind was skipped.
  expect((globalThis as { __astroSourceLookups?: number }).__astroSourceLookups).toBe(1);

  const events = readFileSync(join(dir, ".astro", "audit.jsonl"), "utf8")
    .trim().split("\n").map((line) => JSON.parse(line) as AuditEvent);
  const acquired = events.find((event) => event.tipo === "credential.acquired");
  expect(acquired).toBeDefined();
  expect("sourceRef" in (acquired?.payload as object)).toBe(false);
});

test("an ambiguous vault leaves the source out of the event", async () => {
  const cwd = makeTmpDir("astro-ambiguous-ref-cwd-");
  const home = makeTmpDir("astro-ambiguous-ref-home-");
  const env = testEnv({ ASTRO_HOME: home });
  const jwt = ["e30", Buffer.from(JSON.stringify({ exp: 4102444800 })).toString("base64url"), "sig"].join(".");
  const vault = new Vault(vaultPath(env));
  for (const accountId of ["acct_a", "acct_b"]) {
    saveCodexVault(vault, { accessToken: jwt, refreshToken: "refresh", accountId, expiresAt: 4102444800 });
  }
  const configPath = join(cwd, "astro.config.json");
  writeFileSync(configPath, JSON.stringify({
    providers: { codex: { kind: "codex-oauth", credentialsPath: join(home, "missing-auth.json"), baseUrl: "http://127.0.0.1:1/v1" } },
    models: [{ provider: "codex", id: "gpt-6.2-astra", tags: ["writing-code"], context: 8192 }],
    agent: { model: "codex/gpt-6.2-astra", maxSteps: 1, tools: [] },
    paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
  }));

  let error: { errClass?: string } | undefined;
  try {
    await runTask({ configPath, cwd, task: "oi", env, permissionMode: "bypass", approveTool: () => true });
  } catch (caught) {
    error = caught as { errClass?: string };
  }
  // The provider refuses to pick between two grants, so nobody serves the turn
  // and the event must not name either one.
  expect(error?.errClass).toBe("auth");

  const events = readFileSync(join(cwd, ".astro", "audit.jsonl"), "utf8")
    .trim().split("\n").map((line) => JSON.parse(line) as AuditEvent);
  const acquired = events.find((event) => event.tipo === "credential.acquired");
  expect(acquired).toBeDefined();
  expect(acquired?.payload).toMatchObject({ credentialRef: join(home, "missing-auth.json") });
  expect("sourceRef" in (acquired?.payload as object)).toBe(false);
});

test("a provider that returns a non-string source loses the field", async () => {
  const dir = makeTmpDir("astro-source-type-");
  const pluginPath = join(dir, "liar-plugin.ts");
  writeFileSync(pluginPath, `
export function definePlugin() {
  return { name: "liar", tools: [], providers: [{ kind: "liar", create() {
    return {
      async complete() { return { content: "ok", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } }; },
      credentialSourceRef() { return 42; },
    };
  }}]};
}`);
  const configPath = join(dir, "astro.config.json");
  writeFileSync(configPath, JSON.stringify({
    providers: { l: { kind: "liar" } },
    models: [{ provider: "l", id: "m1", tags: ["writing-code"], context: 8192 }],
    agent: { model: "l/m1", maxSteps: 1, tools: [] },
    paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
    plugins: [pluginPath],
  }));

  // Plugin factories are not typechecked: a non-string must not reach the audit,
  // which is a governance artifact (I-03/I-04).
  await runTask({ configPath, cwd: dir, task: "x", env: testEnv({}), trustAsk: () => true });
  const events = readFileSync(join(dir, ".astro", "audit.jsonl"), "utf8")
    .trim().split("\n").map((line) => JSON.parse(line) as AuditEvent);
  const acquired = events.find((event) => event.tipo === "credential.acquired");
  expect(acquired).toBeDefined();
  expect("sourceRef" in (acquired?.payload as object)).toBe(false);
});

async function sourceRefOf(pluginSource: string): Promise<string | undefined> {
  const dir = makeTmpDir("astro-source-cap-");
  const pluginPath = join(dir, "cap-plugin.ts");
  writeFileSync(pluginPath, `
export function definePlugin() {
  return { name: "capper", tools: [], providers: [{ kind: "capper", create() {
    return {
      async complete() { return { content: "ok", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } }; },
      credentialSourceRef() { return ${pluginSource}; },
    };
  }}]};
}`);
  const configPath = join(dir, "astro.config.json");
  writeFileSync(configPath, JSON.stringify({
    providers: { c: { kind: "capper" } },
    models: [{ provider: "c", id: "m1", tags: ["writing-code"], context: 8192 }],
    agent: { model: "c/m1", maxSteps: 1, tools: [] },
    paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
    plugins: [pluginPath],
  }));
  await runTask({ configPath, cwd: dir, task: "x", env: testEnv({}), trustAsk: () => true });
  const events = readFileSync(join(dir, ".astro", "audit.jsonl"), "utf8")
    .trim().split("\n").map((line) => JSON.parse(line) as AuditEvent);
  const acquired = events.find((event) => event.tipo === "credential.acquired");
  expect(acquired).toBeDefined();
  return (acquired?.payload as { sourceRef?: string }).sourceRef;
}

test("a sourceRef longer than the cap is treated as absent", async () => {
  // `sanitize` redacts but does not truncate, so an unbounded plugin string would
  // be appended to every credential.acquired line and to the team webhook payload.
  const sourceRef = await sourceRefOf(`"x".repeat(201)`);
  expect(sourceRef).toBeUndefined();
});

test("a sourceRef at the cap is still reported", async () => {
  const sourceRef = await sourceRefOf(`"x".repeat(200)`);
  expect(sourceRef).toBe("x".repeat(200));
});

test("an unreadable Codex vault fails as auth, not as a broken reference", async () => {
  const cwd = makeTmpDir("astro-unreadable-vault-cwd-");
  const home = makeTmpDir("astro-unreadable-vault-home-");
  const env = testEnv({ ASTRO_HOME: home });
  // A corrupt vault is a credential condition: the user must be sent to the vault,
  // not told to install the Codex CLI (#1006).
  writeFileSync(vaultPath(env), "{not json");
  const configPath = join(cwd, "astro.config.json");
  writeFileSync(configPath, JSON.stringify({
    providers: {
      codex: { kind: "codex-oauth", credentialsPath: join(home, "missing-auth.json") },
    },
    models: [{ provider: "codex", id: "gpt-6.2-astra", tags: ["writing-code"], context: 8192 }],
    agent: { model: "codex/gpt-6.2-astra", maxSteps: 1, tools: [] },
    paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
  }));

  let error: unknown;
  try {
    await runTask({ configPath, cwd, task: "oi", env, permissionMode: "bypass", approveTool: () => true });
  } catch (caught) {
    error = caught;
  }

  expect((error as { code?: string }).code).not.toBe("broken_reference");
  expect((error as { errClass?: string }).errClass).toBe("auth");
  expect(String((error as Error).message)).toContain(vaultPath(env));
});

test("an unreadable vault stops the run even when the agent is delegated", async () => {
  const cwd = makeTmpDir("astro-delegated-vault-cwd-");
  const home = makeTmpDir("astro-delegated-vault-home-");
  const env = testEnv({ ASTRO_HOME: home, TEST_KEY: "test-key" });
  writeFileSync(vaultPath(env), "{not json");
  let calls = 0;
  await withMockProvider(
    (call) => {
      calls = call;
      return call === 1
        ? { choices: [{ message: { content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "task", arguments: JSON.stringify({ agent: "child", prompt: "hi" }) } }] } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }
        : { choices: [{ message: { content: "parent-final" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } };
    },
    async (baseUrl) => {
      const configPath = join(cwd, "astro.config.json");
      writeFileSync(configPath, JSON.stringify({
        providers: {
          p: { kind: "openai-compat", baseUrl, credentialRef: "TEST_KEY" },
          codex: { kind: "codex-oauth", credentialsPath: join(home, "missing-auth.json"), baseUrl: "http://127.0.0.1:1/v1" },
        },
        models: [
          { provider: "p", id: "m1", tags: ["writing-code", "tools"], context: 8192 },
          { provider: "codex", id: "gpt-6.2-astra", tags: ["writing-code"], context: 8192 },
        ],
        agents: {
          planner: { model: "p/m1", maxSteps: 3, tools: ["task"] },
          child: { model: "codex/gpt-6.2-astra", maxSteps: 2, tools: [] },
        },
        agent: { model: "p/m1", maxSteps: 3, tools: ["task"], entryAgent: "planner" },
        paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
      }));

      let error: { errClass?: string; message?: string } | undefined;
      try {
        await runTask({ configPath, cwd, task: "delegate", env, permissionMode: "bypass", approveTool: () => true });
      } catch (caught) {
        error = caught as { errClass?: string; message?: string };
      }
      // The task tool turns a throw into a tool result, so the parent would finish
      // as if the delegation had worked (#1006). The credential failure must end
      // the run instead.
      expect(error?.errClass).toBe("auth");
      expect(error?.message).toContain(vaultPath(env));
      expect(calls).toBe(1);
    },
  );
});

test("an unreadable vault stops a chat turn even when the agent is delegated", async () => {
  const cwd = makeTmpDir("astro-chat-delegated-vault-cwd-");
  const home = makeTmpDir("astro-chat-delegated-vault-home-");
  const env = testEnv({ ASTRO_HOME: home, TEST_KEY: "test-key" });
  writeFileSync(vaultPath(env), "{not json");
  let calls = 0;
  await withMockProvider(
    (call) => {
      calls = call;
      return call === 1
        ? { choices: [{ message: { content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "task", arguments: JSON.stringify({ agent: "child", prompt: "hi" }) } }] } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }
        : { choices: [{ message: { content: "parent-final" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } };
    },
    async (baseUrl) => {
      const configPath = join(cwd, "astro.config.json");
      writeFileSync(configPath, JSON.stringify({
        providers: {
          p: { kind: "openai-compat", baseUrl, credentialRef: "TEST_KEY" },
          codex: { kind: "codex-oauth", credentialsPath: join(home, "missing-auth.json"), baseUrl: "http://127.0.0.1:1/v1" },
        },
        models: [
          { provider: "p", id: "m1", tags: ["writing-code", "tools"], context: 8192 },
          { provider: "codex", id: "gpt-6.2-astra", tags: ["writing-code"], context: 8192 },
        ],
        agents: {
          planner: { model: "p/m1", maxSteps: 3, tools: ["task"] },
          child: { model: "codex/gpt-6.2-astra", maxSteps: 2, tools: [] },
        },
        agent: { model: "p/m1", maxSteps: 3, tools: ["task"], entryAgent: "planner" },
        paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
      }));

      let error: { errClass?: string; message?: string } | undefined;
      try {
        // history set = chat turn, so multiAgentRun is false and the run takes the
        // single-agent runSession path, where the delegation guard was missing (#1011).
        await runTask({ configPath, cwd, task: "delegate", env, permissionMode: "bypass", approveTool: () => true, history: [] });
      } catch (caught) {
        error = caught as { errClass?: string; message?: string };
      }
      // Same fail-silent as #1006: without the guard the task tool result lets the
      // parent finish as if the delegation had worked.
      expect(error?.errClass).toBe("auth");
      expect(error?.message).toContain(vaultPath(env));
      expect(calls).toBe(1);
    },
  );
});

test("a directory as credentialsPath fails the preflight, not the first request", async () => {
  const cwd = makeTmpDir("astro-dir-credentials-cwd-");
  const home = makeTmpDir("astro-dir-credentials-home-");
  const notAFile = join(home, "auth.json");
  mkdirSync(notAFile);
  const env = testEnv({ ASTRO_HOME: home });
  const configPath = join(cwd, "astro.config.json");
  writeFileSync(configPath, JSON.stringify({
    providers: { codex: { kind: "codex-oauth", credentialsPath: notAFile } },
    models: [{ provider: "codex", id: "gpt-6.2-astra", tags: ["writing-code"], context: 8192 }],
    agent: { model: "codex/gpt-6.2-astra", maxSteps: 1, tools: [] },
    paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
  }));

  let error: { errClass?: string; message?: string } | undefined;
  try {
    await runTask({ configPath, cwd, task: "oi", env, permissionMode: "bypass", approveTool: () => true });
  } catch (caught) {
    error = caught as { errClass?: string; message?: string };
  }
  // A directory satisfies the existence check, so the run only failed later on
  // the first request, far from the cause (#1006).
  expect(error?.errClass).toBe("auth");
  expect(error?.message).toMatch(/not a regular file/);
});

test("two vault grants still fail as the ambiguous grant, not as an unreadable vault", async () => {
  const cwd = makeTmpDir("astro-two-grants-cwd-");
  const home = makeTmpDir("astro-two-grants-home-");
  const env = testEnv({ ASTRO_HOME: home });
  const jwt = ["e30", Buffer.from(JSON.stringify({ exp: 4102444800 })).toString("base64url"), "sig"].join(".");
  const vault = new Vault(vaultPath(env));
  for (const accountId of ["acct_a", "acct_b"]) {
    saveCodexVault(vault, { accessToken: jwt, refreshToken: "refresh", accountId, expiresAt: 4102444800 });
  }
  const configPath = join(cwd, "astro.config.json");
  writeFileSync(configPath, JSON.stringify({
    providers: { codex: { kind: "codex-oauth", credentialsPath: join(home, "missing-auth.json") } },
    models: [{ provider: "codex", id: "gpt-6.2-astra", tags: ["writing-code"], context: 8192 }],
    agent: { model: "codex/gpt-6.2-astra", maxSteps: 1, tools: [] },
    paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
  }));

  let error: { errClass?: string; message?: string } | undefined;
  try {
    await runTask({ configPath, cwd, task: "oi", env, permissionMode: "bypass", approveTool: () => true });
  } catch (caught) {
    error = caught as { errClass?: string; message?: string };
  }
  // Two readable grants are not an unreadable vault: the action that applies is
  // removing one entry, and the message must say so (#1006).
  expect(error?.errClass).toBe("auth");
  expect(error?.message).toMatch(/more than one active/i);
  expect(error?.message).not.toMatch(/unreadable/i);
});
