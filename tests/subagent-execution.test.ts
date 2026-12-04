/** Generation-owned resources, account identity and coordinator transfer (#733, Task 7 of #680). */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auditor } from "../src/audit";
import { validateConfig, type AstroConfig } from "../src/core/config";
import { Registry } from "../src/core/registry";
import { BUILTIN_TOOLS } from "../src/core/app";
import { Ledger } from "../src/ledger";
import { activeLocks } from "../src/agent-lock";
import { NoProgressError } from "../src/loop-guard";
import { PermissionPendingError } from "../src/permissions";
import { createSubagentRuntime, type ChildGeneration, type OpenGenerationRequest } from "../src/subagents/runtime";
import { captureParentExecutionSnapshot } from "../src/subagents/catalog";
import type { CompleteParentExecutionSnapshot } from "../src/subagents/types";
import type { SessionOptions } from "../src/core/session";
import type { ChatMessage } from "../src/providers/types";

const CWD = (): string => mkdtempSync(join(tmpdir(), "astro-subagent-execution-"));
const flush = async (): Promise<void> => { await new Promise((resolve) => setTimeout(resolve, 0)); await new Promise((resolve) => setTimeout(resolve, 0)); };
const CONTEXT = { run: "parent-run", agent: "parent", cwd: "/tmp" };

function config(cwd: string, over: Record<string, unknown> = {}): AstroConfig {
  return validateConfig({
    providers: {
      p: { kind: "openai-compat", baseUrl: "http://127.0.0.1:1/v1", credentialRef: "SHARED", quotaDomain: "shared" },
      backup: { kind: "openai-compat", baseUrl: "http://127.0.0.1:1/v1", credentialRef: "BACKUP", quotaDomain: "shared" },
    },
    models: [
      { provider: "p", id: "routed", tags: ["tools"], context: 8_192, price: { inputPerM: 1, outputPerM: 1, fonte: "test", verificado: true } },
      { provider: "p", id: "new", tags: ["tools"], context: 8_192, price: { inputPerM: 1, outputPerM: 1, fonte: "test", verificado: true } },
      { provider: "p", id: "target", tags: ["tools"], context: 8_192, price: { inputPerM: 1, outputPerM: 1, fonte: "test", verificado: true } },
      { provider: "backup", id: "routed", tags: ["tools"], context: 8_192, price: { inputPerM: 1, outputPerM: 1, fonte: "test", verificado: true } },
    ],
    agent: { model: "p/routed", maxSteps: 50, tools: ["read_file", "grep", "glob", "list_dir", "git_status", "git_diff", "lsp"] },
    paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
    ...over,
  });
}

function snapshot(cwd: string, over: Partial<CompleteParentExecutionSnapshot> = {}): CompleteParentExecutionSnapshot {
  return captureParentExecutionSnapshot({
    run: "parent-run", agent: "parent", cwd, model: "p/routed",
    allow: ["read_file", "grep", "glob", "list_dir", "git_status", "git_diff", "lsp"],
    ceiling: ["read_file", "grep", "glob", "list_dir", "git_status", "git_diff", "lsp"],
    permission: "full", permissionMode: "bypass", maxSteps: 3, maxTurns: 20, maxRoundsPerTurn: 20,
    approvalTimeoutMs: 1_000, outputLimitTokens: 1_000,
    protectedPaths: [], secretEnvNames: [], allowCritical: [], allowSensitive: [],
    paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
    shell: { mode: "off", sandbox: false, rules: [], approvals: [] },
    ...over,
  });
}

function request(cwd: string, over: Partial<OpenGenerationRequest> = {}): OpenGenerationRequest {
  return {
    snapshot: snapshot(cwd), parentSessionID: "parent-1", childSessionID: "sub-test", generation: 1,
    executionRunID: "execution-1", agentExecutionID: "agent-execution-1",
    agent: "general", description: "inspect", promptHash: "prompt-hash",
    signal: new AbortController().signal,
    ...over,
  };
}

function final(messages: ChatMessage[], steps = 1): { final: string; steps: number; messages: ChatMessage[]; appended: ChatMessage[] } {
  return { final: "ok", steps, messages, appended: messages.slice(1) };
}

function setup(over: Record<string, unknown> = {}) {
  const cwd = CWD();
  const cfg = config(cwd, over);
  const registry = new Registry(cfg);
  const ledger = new Ledger(join(cwd, ".astro", "ledger.jsonl"));
  const audit = new Auditor(join(cwd, ".astro", "audit.jsonl"));
  return { cwd, cfg, registry, ledger, audit };
}

async function factoryFor(h: ReturnType<typeof setup>, over: Record<string, unknown> = {}) {
  const { createSubagentGenerationFactory } = await import("../src/subagents/execution");
  return createSubagentGenerationFactory({
    config: h.cfg, registry: h.registry, ledger: h.ledger, audit: h.audit,
    env: { SHARED: "x", BACKUP: "y" }, tools: BUILTIN_TOOLS,
    ...over,
  });
}

describe("generation resource ownership (#733)", () => {
  test("provider, executor and account lease stay owned until each generation closes", async () => {
    const h = setup();
    const running: SessionOptions[] = [];
    const factory = await factoryFor(h, {
      sessionRunner: (opts: SessionOptions) => {
        running.push(opts);
        return new Promise((_, reject) => opts.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }));
      },
    });
    const first = await factory(request(h.cwd));
    const second = await factory(request(h.cwd, { childSessionID: "sub-two", executionRunID: "execution-2", agentExecutionID: "agent-execution-2" }));
    void first.run("first", new AbortController().signal);
    void second.run("second", new AbortController().signal);
    await flush();
    expect(running).toHaveLength(2);
    expect(new Set(running.map((opts) => opts.executor)).size).toBe(2);
    expect(new Set(running.map((opts) => opts.provider)).size).toBe(2);
    expect(activeLocks(h.ledger)).toHaveLength(2);
    await first.close();
    expect(activeLocks(h.ledger)).toHaveLength(1);
    await second.close();
    expect(activeLocks(h.ledger)).toEqual([]);
    await first.close();
    expect(activeLocks(h.ledger)).toEqual([]);
  });

  test("abort and close during suspended account acquisition roll back before any resource starts", async () => {
    for (const [reason, code] of [[undefined, "foreground_timeout"], ["close_timeout", "close_timeout"]] as const) {
      const h = setup();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const factory = await factoryFor(h, { beforeAcquire: () => gate });
      const controller = new AbortController();
      const pending = factory(request(h.cwd, { signal: controller.signal }));
      controller.abort(reason);
      await expect(pending).rejects.toMatchObject({ code });
      release();
      await flush();
      expect(activeLocks(h.ledger)).toEqual([]);
    }
  });

  test("two factory processes share the same account cap and a closed lease admits the next generation", async () => {
    const h = setup();
    const firstFactory = await factoryFor(h, { maxConcurrent: 2 });
    const secondFactory = await factoryFor(h, { maxConcurrent: 2 });
    const thirdFactory = await factoryFor(h, { maxConcurrent: 2 });
    const first = await firstFactory(request(h.cwd));
    const second = await secondFactory(request(h.cwd, { childSessionID: "sub-two", executionRunID: "execution-2", agentExecutionID: "agent-execution-2" }));
    await expect(thirdFactory(request(h.cwd, { childSessionID: "sub-three", executionRunID: "execution-3", agentExecutionID: "agent-execution-3" })))
      .rejects.toMatchObject({ code: "account_locked" });
    await first.close();
    const third = await thirdFactory(request(h.cwd, { childSessionID: "sub-three", executionRunID: "execution-3", agentExecutionID: "agent-execution-3" }));
    await second.close();
    await third.close();
    expect(activeLocks(h.ledger)).toEqual([]);
  });

  test("abort after the lease but before assembly completes releases exactly that lease", async () => {
    const h = setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const factory = await factoryFor(h, { beforeAssemble: () => gate });
    const controller = new AbortController();
    const pending = factory(request(h.cwd, { signal: controller.signal }));
    await flush();
    expect(activeLocks(h.ledger)).toHaveLength(1);
    controller.abort();
    release();
    await expect(pending).rejects.toMatchObject({ code: "foreground_timeout" });
    expect(activeLocks(h.ledger)).toEqual([]);
  });

  test("quota refusal is fail-closed and all factory audit fields exclude prompts, payloads and raw errors", async () => {
    const h = setup();
    let called = false;
    const factory = await factoryFor(h, { quotaLimits: { shared: { dailyTokens: 0 } }, sessionRunner: () => { called = true; throw new Error("must not run"); } });
    await expect(factory(request(h.cwd, { description: "PROMPT_CANARY_NEVER_AUDIT" }))).rejects.toMatchObject({ code: "child_failed" });
    expect(called).toBe(false);
    expect(activeLocks(h.ledger)).toEqual([]);
    const auditText = readFileSync(join(h.cwd, ".astro", "audit.jsonl"), "utf8");
    expect(auditText).not.toContain("PROMPT_CANARY_NEVER_AUDIT");
    expect(auditText).not.toContain("must not run");
  });

  test("a real provider fallback moves the held identity to the backup account", async () => {
    const cwd = CWD();
    const server = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const url = new URL(req.url);
        if (url.hostname === "127.0.0.1") return new Response("upstream failed", { status: 500 });
        return Response.json({ choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
      },
    });
    try {
      // Bun.serve builds `req.url` from the client Host header, so the same
      // server answers 500 on the `127.0.0.1` host and 200 on the `localhost`
      // host; the backup provider dials the latter to reach the real fallback.
      const primary = `http://127.0.0.1:${server.port}/v1`;
      const backup = `http://localhost:${server.port}/v1`;
      const cfg = config(cwd, {
        providers: {
          p: { kind: "openai-compat", baseUrl: primary, credentialRef: "SHARED", fallback: ["backup"], quotaDomain: "shared" },
          backup: { kind: "openai-compat", baseUrl: backup, credentialRef: "BACKUP", quotaDomain: "shared" },
        },
      });
      const registry = new Registry(cfg);
      const ledger = new Ledger(join(cwd, ".astro", "ledger.jsonl"));
      const audit = new Auditor(join(cwd, ".astro", "audit.jsonl"));
      const h = { cwd, cfg, registry, ledger, audit };
      const factory = await factoryFor(h);
      const generation = await factory(request(cwd));
      const turn = await generation.run("inspect", new AbortController().signal);
      expect(turn.final).toBe(true);
      expect(activeLocks(ledger)[0]?.accountRef).toBe("BACKUP");
      await generation.close();
      expect(activeLocks(ledger)).toEqual([]);
    } finally {
      server.stop(true);
    }
  });

  test("configured identity changes require approveSwap and denial rolls back the new generation", async () => {
    const h = setup();
    const target = { model: "p/target", tools: ["read_file"] };
    const swaps: unknown[] = [];
    const factory = await factoryFor(h, {
      getAgent: () => target,
      approveSwap: async (request: unknown) => { swaps.push(request); return true; },
      sessionRunner: (_opts: SessionOptions, task: string) => final([{ role: "user", content: task }]),
    });
    const first = await factory(request(h.cwd, { agent: "custom" }));
    await first.run("one", new AbortController().signal);
    target.model = "p/new";
    const second = await factory(request(h.cwd, { agent: "custom", generation: 2, executionRunID: "execution-2", agentExecutionID: "agent-execution-2", original: {
      snapshot: first.execution!, usage: first.usage!,
    } }));
    expect(swaps).toHaveLength(1);
    expect(swaps[0]).toMatchObject({ from: { provider: "p", model: "target" }, to: { provider: "p", model: "new" } });
    await first.close();
    await second.close();

    target.model = "p/routed";
    const deniedFactory = await factoryFor(h, { getAgent: () => target, approveSwap: async () => false });
    await expect(deniedFactory(request(h.cwd, { agent: "custom", generation: 2, executionRunID: "execution-denied", agentExecutionID: "agent-denied", original: {
      snapshot: first.execution!, usage: first.usage!,
    } }))).rejects.toMatchObject({ code: "child_failed" });
    expect(activeLocks(h.ledger)).toEqual([]);
  });

  test("late usage with the same executionRunID and ledgerSeq is recorded once without sibling double counting", async () => {
    const h = setup();
    const factory = await factoryFor(h, {
      sessionRunner: (opts: SessionOptions, task: string) => {
        const entry = { run: opts.run, agent: opts.agent, provider: "p", model: "routed", quotaDomain: "shared", tokensIn: 1, tokensOut: 1, seq: 7 };
        const price = { inputPerM: 1, outputPerM: 1, fonte: "test", verificado: true };
        opts.ledger.record(entry, price);
        opts.ledger.record(entry, price);
        return final([{ role: "user", content: task }]);
      },
    });
    const generation = await factory(request(h.cwd));
    await generation.run("dedupe", new AbortController().signal);
    const entries = h.ledger.readAllEntries().filter((entry) => (entry as unknown as { executionRunID?: string }).executionRunID === "execution-1");
    expect(entries).toHaveLength(1);
    expect(generation.usage?.costUsd).toBeCloseTo(0.000002, 10);
    await generation.close();
  });

  test("child generation SessionOptions carry the approvalScope keyed by parent, child and generation (#770/#805)", async () => {
    const h = setup();
    const running: SessionOptions[] = [];
    const factory = await factoryFor(h, {
      sessionRunner: (opts: SessionOptions, task: string) => {
        running.push(opts);
        return final([{ role: "user", content: task }]);
      },
    });
    const req = request(h.cwd);
    (req as unknown as Record<string, unknown>).parentSessionID = "parent-1";
    const generation = await factory(req);
    await generation.run("probe", new AbortController().signal);
    expect(running).toHaveLength(1);
    expect((running[0] as unknown as Record<string, unknown>).approvalScope).toEqual({
      parentSessionID: "parent-1", childSessionID: "sub-test", generation: 1,
    });
    await generation.close();
  });

  test("unknown agents fail closed before acquiring the account", async () => {
    const h = setup();
    const factory = await factoryFor(h);
    await expect(factory(request(h.cwd, { agent: "missing" }))).rejects.toMatchObject({ code: "unknown_agent" });
    expect(activeLocks(h.ledger)).toEqual([]);
  });
});

describe("factory/coordinator resume and current-parent revalidation (#733)", () => {
  test("resume transfers without mutation, failed admission retains it and current parent only narrows the original", async () => {
    const h = setup();
    const seen: { resume?: OpenGenerationRequest["resume"]; snapshot: CompleteParentExecutionSnapshot; executionRunID: string }[] = [];
    const factory = await factoryFor(h, {
      beforeAcquire: (req: OpenGenerationRequest) => {
        seen.push({ resume: req.resume, snapshot: req.snapshot as CompleteParentExecutionSnapshot, executionRunID: req.executionRunID });
        if (seen.length === 2) throw new Error("ADMISSION_CANARY_NEVER_PUBLIC");
      },
      sessionRunner: (_opts: SessionOptions, task: string) => {
        if (seen.length === 1) throw new NoProgressError(1, 1);
        return final([{ role: "user", content: task }]);
      },
    });
    const runtime = createSubagentRuntime({
      auditor: h.audit, maxActive: 8, spawnLimit: 16, closeTimeoutMs: 25,
      openGeneration: (req) => factory(req),
    });
    const parent = runtime.openParent({ parentSessionID: "parent", deliver: () => {} });
    const created = await parent.execute({ agent: "general", description: "inspect", prompt: "first", background: true }, { ...CONTEXT, cwd: h.cwd, snapshot: snapshot(h.cwd) });
    const paused = await parent.execute({ action: "wait", sessionID: created.sessionID!, generation: 1, timeoutMs: 100 }, { ...CONTEXT, cwd: h.cwd });
    expect(paused.status).toBe("paused");

    const failed = await parent.execute({ sessionID: created.sessionID!, generation: 2, prompt: "second", background: true }, {
      ...CONTEXT, cwd: h.cwd, currentSnapshot: snapshot(h.cwd, { model: "p/new", maxSteps: 4 }),
    });
    expect(failed).toMatchObject({ isError: true, code: "child_failed" });
    const resumed = await parent.execute({ sessionID: created.sessionID!, generation: 2, prompt: "second", background: true }, {
      ...CONTEXT, cwd: h.cwd, currentSnapshot: snapshot(h.cwd, { model: "p/new", maxSteps: 4 }),
    });
    expect(resumed.status).toBe("running");
    const completed = await parent.execute({ action: "wait", sessionID: created.sessionID!, generation: 2, timeoutMs: 100 }, { ...CONTEXT, cwd: h.cwd });
    expect(completed.status).toBe("completed");
    expect(seen[2]?.snapshot.model).toBe("p/new");
    // The retained checkpoint carries the executionRunID of the generation that produced it.
    expect(seen[2]?.resume?.checkpoint).toMatchObject({ executionRunID: seen[0]?.executionRunID });
    expect(seen[2]?.resume?.messages).toBe(seen[1]?.resume?.messages);
    expect(Object.isFrozen(seen[2]?.resume?.messages)).toBe(true);

    const exhausted = await parent.execute({ sessionID: created.sessionID!, generation: 3, prompt: "third", background: true }, {
      ...CONTEXT, cwd: h.cwd, currentSnapshot: snapshot(h.cwd, { maxSteps: 2 }),
    });
    expect(exhausted).toMatchObject({ isError: true, code: "spawn_limit_exceeded" });
    await runtime.close();
  });

  test("non-TTY permission pending pauses resumably: slot released, no retry, hash-only audit (#770)", async () => {
    const h = setup();
    const seen: OpenGenerationRequest[] = [];
    let runs = 0;
    const factory = await factoryFor(h, {
      beforeAcquire: (req: OpenGenerationRequest) => { seen.push(req); },
      sessionRunner: (_opts: SessionOptions, task: string) => {
        runs += 1;
        if (runs === 1) throw new PermissionPendingError({ name: "write_file", action: "edit", mode: "ask" });
        return final([{ role: "user", content: task }]);
      },
    });
    const runtime = createSubagentRuntime({
      auditor: h.audit, maxActive: 2, spawnLimit: 8, closeTimeoutMs: 100,
      openGeneration: (req) => factory(req),
    });
    const parent = runtime.openParent({ parentSessionID: "parent", deliver: () => {} });
    const ctx = { ...CONTEXT, cwd: h.cwd, snapshot: snapshot(h.cwd) };
    const created = await parent.execute({ agent: "general", description: "inspect", prompt: "PROMPT_CANARY_770", background: true }, ctx);
    const paused = await parent.execute({ action: "wait", sessionID: created.sessionID!, generation: 1, timeoutMs: 500 }, ctx);
    expect(paused).toMatchObject({ isError: false, status: "paused", generation: 1, sessionID: created.sessionID });
    expect((paused as { output?: string }).output).toContain("permission_pending");
    expect(runs).toBe(1); // no automatic retry

    // Slot released: with maxActive 2 (parent epoch + one child) a sibling fits right away.
    const sibling = await parent.execute({ agent: "general", description: "sibling", prompt: "sibling prompt", background: true }, ctx);
    expect(sibling).toMatchObject({ isError: false, status: "running" });

    // Hash-only audit: the prompt canary never reaches the audit file.
    const auditText = readFileSync(join(h.cwd, ".astro", "audit.jsonl"), "utf8");
    expect(auditText).not.toContain("PROMPT_CANARY_770");
    const settled = h.audit.readAll().find((e) => e.tipo === "subagent.settled" && e.payload.status === "paused");
    expect(settled?.payload).toMatchObject({ childSessionID: created.sessionID, generation: 1 });

    // Resumable only by an explicit new generation, which receives the paused checkpoint.
    const resumed = await parent.execute({ sessionID: created.sessionID!, generation: 2, prompt: "again", background: true }, ctx);
    expect(resumed).toMatchObject({ isError: false, status: "running" });
    const completed = await parent.execute({ action: "wait", sessionID: created.sessionID!, generation: 2, timeoutMs: 500 }, ctx);
    expect(completed.status).toBe("completed");
    expect(seen.at(-1)?.resume?.checkpoint).toMatchObject({
      executionRunID: seen[0]?.executionRunID, childSessionID: created.sessionID, generation: 1,
    });
    await runtime.close();
  });
});
