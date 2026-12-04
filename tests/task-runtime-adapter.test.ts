/**
 * Task 11 of #680 (#836, spec §4/§5): the legacy `task` delegate unified onto
 * the composed subagent runtime via `createTaskRuntimeAdapter(runtime)`.
 *
 * RED: on the base commit the export is absent from `src/tools/task.ts` and
 * `runTask` does not wire it behind a live parent epoch handle, so the suites
 * below fail — the failing run is the RED evidence for the PR.
 *
 * GREEN expectations: every delegation is one foreground create
 * (`background: false`), so the coordinator preclaims local delivery (inbox
 * `wait-claimed` → `delivered`, never `inbox-claimed`) and the legacy path
 * never creates an automatic wake; IDs keep the legacy `<run>.task.<uuid>`
 * space and failures map to `child_failed` naming that session; serial/fan-out
 * and per-run accounting go through the real runtime; the `resume` path stays
 * untouched (typed `session_missing` for adapter-born children).
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activeLocks } from "../src/agent-lock";
import { Auditor } from "../src/audit";
import { BUILTIN_TOOLS, runTask } from "../src/core/app";
import { Registry } from "../src/core/registry";
import type { SessionOptions } from "../src/core/session";
import { Ledger } from "../src/ledger";
import { loadEffectiveConfig } from "../src/providers/profiles";
import type { ChatMessage } from "../src/providers/types";
import { createSubagentGenerationFactory } from "../src/subagents/execution";
import { captureParentExecutionSnapshot } from "../src/subagents/catalog";
import { createSubagentRuntime, type ParentSubagentHandle } from "../src/subagents/runtime";
import {
  SUBAGENT_LIMITS,
  type CompleteParentExecutionSnapshot,
  type ParentSubagentRuntime,
  type SubagentOperation,
  type SubagentResult,
} from "../src/subagents/types";
import type { TaskToolDeps } from "../src/tools/task";
import { testEnv } from "./setup";

const dir = () => mkdtempSync(join(tmpdir(), "astro-836-"));
const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};
const waitFor = async (check: () => boolean, ms: number): Promise<boolean> => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await Bun.sleep(20);
  }
  return check();
};

const final = (content: string): Response =>
  Response.json({ choices: [{ message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
const toolCall = (name: string, args: unknown): Response =>
  Response.json({
    choices: [{
      message: {
        content: "",
        tool_calls: [{ id: `c-${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } }],
      },
    }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  });

type Body = { messages?: Array<{ role: string; content: unknown }> };
const toolResult = (body: Body): Record<string, unknown> | undefined => {
  for (const message of [...(body.messages ?? [])].reverse()) {
    if (message.role !== "tool" || typeof message.content !== "string") continue;
    try { return JSON.parse(message.content) as Record<string, unknown>; } catch { /* not a JSON result */ }
  }
  return undefined;
};

const CANARY = "CANARY-836-Prompt-9f1e2-segredo";

interface Probe { active: number; max: number; runs: string[]; locksDuring: string[][]; childSystems: string[] }

interface SetupOpts {
  mode?: "single" | "fanout" | "resume" | "unknown";
  parallel?: boolean;
  childMode?: "ok" | "fail";
  gate?: Promise<void>;
  runId?: string;
  maxActive?: number;
}

/** Real composed runtime (coordinator + inbox + real generation factory) over the project config. */
function setup(opts: SetupOpts = {}) {
  const cwd = dir();
  const runId = opts.runId ?? "r-compose-1";
  const bodies: Body[] = [];
  const childSystems: string[] = [];
  let parentCalls = 0;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as Body;
      const system = body.messages?.[0]?.content;
      if (system === "build-agent" || system === "build2-agent") {
        childSystems.push(String(system));
        bodies.push(body);
        return final("legacy-child-final");
      }
      if (system === "parent-agent") {
        parentCalls += 1;
        bodies.push(body);
        if (parentCalls === 1) {
          const mode = opts.mode ?? "single";
          if (mode === "fanout") return toolCall("task", { tasks: [{ agent: "build", prompt: "um" }, { agent: "build2", prompt: "dois" }] });
          if (mode === "unknown") return toolCall("task", { agent: "ghost", prompt: "x" });
          return toolCall("task", { agent: "build", prompt: CANARY });
        }
        if (parentCalls === 2 && (opts.mode ?? "single") === "resume") {
          const sessionId = String(toolResult(bodies.at(-1) ?? {})?.session_id ?? "");
          return toolCall("task", { session_id: sessionId, instruction: "continue" });
        }
        return final("parent-final");
      }
      return final("unexpected-system");
    },
  });
  const configPath = join(cwd, "astro.config.json");
  writeFileSync(configPath, JSON.stringify({
    providers: { p: { kind: "openai-compat", baseUrl: `http://127.0.0.1:${server.port}/v1`, credentialRef: "KEY" } },
    models: [{ provider: "p", id: "m1", tags: ["writing-code"], context: 8192, price: { inputPerM: 1, outputPerM: 1, fonte: "t", verificado: false } }],
    agent: { model: "p/m1", maxSteps: 8, tools: ["task", "read_file"], entryAgent: "plan" },
    agents: {
      maxActive: opts.maxActive ?? 3,
      plan: { model: "p/m1", maxSteps: 8, tools: ["task", "read_file"], systemPrompt: "parent-agent" },
      build: { model: "p/m1", maxSteps: 3, tools: ["read_file"], systemPrompt: "build-agent" },
      build2: { model: "p/m1", maxSteps: 3, tools: ["read_file"], systemPrompt: "build2-agent" },
    },
    ...(opts.parallel === true ? { spawn: { parallel: true, maxConcurrent: 4 } } : {}),
    paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
  }));
  const env = testEnv({ KEY: "k" });
  const effective = loadEffectiveConfig(configPath, { env });
  const registry = new Registry(effective.config);
  const ledger = new Ledger(join(cwd, ".astro", "ledger.jsonl"));
  const audit = new Auditor(join(cwd, ".astro", "audit.jsonl"));
  const probe: Probe = { active: 0, max: 0, runs: [], locksDuring: [], childSystems };
  const sessionRunner = async (session: SessionOptions, prompt: string) => {
    probe.active += 1;
    probe.max = Math.max(probe.max, probe.active);
    probe.runs.push(session.run);
    probe.locksDuring.push(activeLocks(ledger).map((lock) => lock.run));
    try {
      if (opts.gate !== undefined) await opts.gate;
      if (opts.childMode === "fail") throw new Error("child exploded");
      session.ledger.record({
        run: session.run, agent: session.agent, provider: "p", model: "m1",
        quotaDomain: "default", tokensIn: 10, tokensOut: 5, callHashes: [],
      });
      const content = `child-final:${prompt}`;
      const messages: ChatMessage[] = [{ role: "user", content: prompt }, { role: "assistant", content }];
      return { final: content, steps: 1, messages, appended: messages.slice(1), servedModels: ["p/m1"] };
    } finally {
      probe.active -= 1;
    }
  };
  const runtime = createSubagentRuntime({
    auditor: audit,
    maxActive: effective.config.maxActive ?? 2,
    spawnLimit: 8,
    openGeneration: createSubagentGenerationFactory({
      config: effective.config, registry, ledger, audit, env, tools: BUILTIN_TOOLS, sessionRunner,
    }),
  });
  const deliverCalls: SubagentResult[] = [];
  const handle: ParentSubagentHandle = runtime.openParent({
    parentSessionID: runId,
    deliver: (outcome) => { deliverCalls.push(outcome); },
  });
  const operations: SubagentOperation[] = [];
  const outcomes: SubagentResult[] = [];
  const recording: ParentSubagentRuntime = {
    execute: async (operation, context) => {
      operations.push(operation);
      const outcome = await handle.execute(operation, context);
      outcomes.push(outcome);
      return outcome;
    },
    handoffState: () => handle.handoffState?.() ?? { childrenActive: false, checkpointMissing: false, closeTimedOut: false },
  };
  const cleanup = async (): Promise<void> => {
    server.stop(true);
    await handle.close();
    await runtime.close();
  };
  return { cwd, configPath, server, env, runtime, handle, recording, deliverCalls, operations, outcomes, audit, ledger, probe, bodies, runId, cleanup };
}

const directSnapshot = (cwd: string): CompleteParentExecutionSnapshot => captureParentExecutionSnapshot({
  run: "r-direct", agent: "plan", cwd, model: "p/m1",
  allow: ["task", "read_file"], ceiling: ["task", "read_file"],
  permission: "full", permissionMode: "bypass", maxSteps: 8, maxTurns: 20, maxRoundsPerTurn: 20,
  approvalTimeoutMs: 1_000, outputLimitTokens: 1_000,
  protectedPaths: [], secretEnvNames: [], allowCritical: [], allowSensitive: [],
  paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
  shell: { mode: "off", sandbox: false, rules: [], approvals: [] },
});

const adapterOf = async (runtime: ParentSubagentRuntime) => {
  const mod = await import("../src/tools/task");
  const createTaskRuntimeAdapter = (mod as unknown as Record<string, unknown>).createTaskRuntimeAdapter as
    | ((runtime: ParentSubagentRuntime) => Pick<TaskToolDeps, "delegate">) | undefined;
  return createTaskRuntimeAdapter?.(runtime);
};

describe("Task 11 (#836): createTaskRuntimeAdapter surface", () => {
  test("the export exists and returns exactly the delegate dep", async () => {
    const mod = await import("../src/tools/task");
    const createTaskRuntimeAdapter = (mod as unknown as Record<string, unknown>).createTaskRuntimeAdapter;
    expect(typeof createTaskRuntimeAdapter).toBe("function"); // RED: absent on the base commit
    const h = setup();
    try {
      const adapter = await adapterOf(h.recording);
      expect(Object.keys(adapter ?? {})).toEqual(["delegate"]);
      expect(typeof adapter?.delegate).toBe("function");
    } finally {
      await h.cleanup();
    }
  });
});

describe("Task 11 (#836): direct adapter — foreground preclaim, IDs, zero wakes", () => {
  test("one delegation is one foreground create; the settled record is preclaimed and never wakes", async () => {
    const h = setup();
    try {
      const adapter = await adapterOf(h.recording);
      expect(adapter).toBeDefined(); // RED: undefined on the base commit
      const delegation = await adapter!.delegate({
        agent: "build", prompt: CANARY, fromAgent: "plan", run: "r-direct", cwd: h.cwd, snapshot: directSnapshot(h.cwd),
      });
      // Legacy ID space preserved: `<run>.task.<uuid>`.
      expect(typeof delegation === "string" ? delegation : delegation.sessionId).toMatch(/^r-direct\.task\.[0-9a-f-]{36}$/);
      expect(typeof delegation !== "string" && delegation.output).toBe(`child-final:${CANARY}`);
      // The operation is a foreground create (preclaim), bounded description.
      expect(h.operations).toHaveLength(1);
      expect(h.operations[0]).toMatchObject({ agent: "build", background: false, timeoutMs: SUBAGENT_LIMITS.timeoutMaxMs, prompt: CANARY });
      const description = (h.operations[0] as { description?: unknown }).description;
      expect(typeof description).toBe("string");
      expect((description as string).length).toBeLessThanOrEqual(SUBAGENT_LIMITS.descriptionMaxChars);
      expect(description).toMatch(/^task build #[a-f0-9]{16}$/);
      // Preclaim: the settled inbox record goes wait-claimed → delivered, never inbox-claimed.
      const outcome = h.outcomes[0]!;
      expect(outcome).toMatchObject({ isError: false, status: "completed", generation: 1 });
      const record = h.handle.inbox.get(outcome.sessionID!, outcome.generation!);
      expect(record?.state).toBe("delivered");
      expect(h.handle.inbox.ready()).toEqual([]);
      expect(h.deliverCalls).toEqual([]); // zero automatic wakes
      // Hash-only audit (I-03): the prompt never reaches the audit file.
      expect(JSON.stringify(h.audit.readAll())).not.toContain(CANARY);
      expect(h.audit.readAll().some((event) => event.tipo === "subagent.admitted")).toBe(true);
      // Built-ins never become `task` targets (spec §3), even at the adapter seam.
      await expect(adapter!.delegate({
        agent: "general", prompt: "x", fromAgent: "plan", run: "r-direct", cwd: h.cwd, snapshot: directSnapshot(h.cwd),
      })).rejects.toThrow(/not a task target/);
      expect(h.operations).toHaveLength(1);
    } finally {
      await h.cleanup();
    }
  });

  test("a runtime refusal is a ChildDelegationError naming the legacy session", async () => {
    const h = setup({ maxActive: 1 }); // the open epoch alone exhausts the root cap
    try {
      const adapter = await adapterOf(h.recording);
      expect(adapter).toBeDefined(); // RED
      await expect(adapter!.delegate({
        agent: "build", prompt: "x", fromAgent: "plan", run: "r-cap", cwd: h.cwd, snapshot: directSnapshot(h.cwd),
      })).rejects.toMatchObject({ name: "ChildDelegationError", session: expect.stringMatching(/^r-cap\.task\.[0-9a-f-]{36}$/) });
      expect(h.deliverCalls).toEqual([]);
    } finally {
      await h.cleanup();
    }
  });
});

describe("Task 11 (#836): through the real composed app/task adapter", () => {
  test("single task: foreground preclaim, legacy session_id, accounting, zero wakes", async () => {
    const h = setup({ mode: "single" });
    try {
      const report = await runTask({
        configPath: h.configPath, cwd: h.cwd, task: "PARENT-TASK-836", env: h.env, runId: h.runId,
        subagents: h.recording, permissionMode: "bypass", approveTool: () => true,
      });
      expect(report.final).toBe("parent-final");
      // The tool result keeps the legacy contract: session_id + output.
      const result = toolResult(h.bodies.at(-1) ?? {});
      expect(String(result?.session_id)).toMatch(new RegExp(`^${h.runId}\\.task\\.[0-9a-f-]{36}$`));
      expect(result?.output).toBe(`child-final:${CANARY}`);
      // One foreground create through the runtime.
      expect(h.operations).toHaveLength(1);
      expect(h.operations[0]).toMatchObject({ agent: "build", background: false });
      // Zero wakes from the legacy path; every settled record is preclaimed-delivered.
      await flush();
      expect(h.deliverCalls).toEqual([]);
      expect(h.handle.inbox.ready()).toEqual([]);
      for (const outcome of h.outcomes) {
        const record = h.handle.inbox.get(outcome.sessionID!, outcome.generation!);
        expect(record?.state).toBe("delivered");
      }
      const events = h.audit.readAll();
      expect(events.some((event) => event.tipo === "subagent.wake")).toBe(false);
      expect(events.some((event) => event.tipo === "subagent.settled" && (event.payload as { status?: string }).status === "completed")).toBe(true);
      expect(JSON.stringify(events)).not.toContain(CANARY);
      expect(JSON.stringify(events)).not.toContain("PARENT-TASK-836");
      // Per-run accounting: the generation leased its own account lock and its
      // usage is stamped with the executionRunID in the shared ledger.
      expect(h.probe.locksDuring.flat()).toContain(h.probe.runs[0]!);
      const stamped = h.ledger.readAll().filter((entry) => (entry as { executionRunID?: unknown }).executionRunID !== undefined);
      expect(stamped.length).toBeGreaterThan(0);
      expect(stamped.every((entry) => entry.run.startsWith("run-") && entry.tokensIn === 10)).toBe(true);
      expect(activeLocks(h.ledger).every((lock) => !lock.run.startsWith("run-"))).toBe(true);
    } finally {
      await h.cleanup();
    }
  });

  test("errors: unknown agent never reaches the runtime; a failed child names its legacy session", async () => {
    const unknown = setup({ mode: "unknown" });
    try {
      const report = await runTask({
        configPath: unknown.configPath, cwd: unknown.cwd, task: "t", env: unknown.env, runId: unknown.runId,
        subagents: unknown.recording, permissionMode: "bypass", approveTool: () => true,
      });
      expect(report.final).toBe("parent-final");
      expect(toolResult(unknown.bodies.at(-1) ?? {})?.error).toBe("unknown_agent");
      expect(unknown.operations).toEqual([]);
    } finally {
      await unknown.cleanup();
    }

    const failing = setup({ mode: "single", childMode: "fail" });
    try {
      const report = await runTask({
        configPath: failing.configPath, cwd: failing.cwd, task: "t", env: failing.env, runId: failing.runId,
        subagents: failing.recording, permissionMode: "bypass", approveTool: () => true,
      });
      expect(report.final).toBe("parent-final");
      const result = toolResult(failing.bodies.at(-1) ?? {});
      expect(result?.error).toBe("child_failed");
      expect(String(result?.session_id)).toMatch(new RegExp(`^${failing.runId}\\.task\\.`));
      await flush();
      expect(failing.deliverCalls).toEqual([]); // even a failed legacy child never wakes
    } finally {
      await failing.cleanup();
    }
  });

  test("serial fan-out (no spawn.parallel): input order, one at a time, zero wakes", async () => {
    const h = setup({ mode: "fanout" });
    try {
      const report = await runTask({
        configPath: h.configPath, cwd: h.cwd, task: "t", env: h.env, runId: h.runId,
        subagents: h.recording, permissionMode: "bypass", approveTool: () => true,
      });
      expect(report.final).toBe("parent-final");
      const result = toolResult(h.bodies.at(-1) ?? {}) as { tasks?: Array<{ taskId: string; agent: string; status: string; output?: string }> };
      expect(result.tasks?.map((item) => [item.taskId, item.agent, item.status, item.output])).toEqual([
        ["t1", "build", "ok", "child-final:um"],
        ["t2", "build2", "ok", "child-final:dois"],
      ]);
      expect(h.probe.max).toBe(1); // serial: never two generations at once
      expect(h.operations).toHaveLength(2);
      expect(h.operations.every((operation) => "agent" in operation && operation.background === false)).toBe(true);
      await flush();
      expect(h.deliverCalls).toEqual([]);
      expect(h.handle.inbox.ready()).toEqual([]);
      expect(h.outcomes).toHaveLength(2);
      for (const outcome of h.outcomes) {
        expect(h.handle.inbox.get(outcome.sessionID!, outcome.generation!)?.state).toBe("delivered");
      }
    } finally {
      await h.cleanup();
    }
  });

  test("parallel fan-out (spawn.parallel): two generations in flight, still zero wakes", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const h = setup({ mode: "fanout", parallel: true, gate });
    try {
      const pending = runTask({
        configPath: h.configPath, cwd: h.cwd, task: "t", env: h.env, runId: h.runId,
        subagents: h.recording, permissionMode: "bypass", approveTool: () => true,
      });
      // Both children must be admitted and running before either is released.
      expect(await waitFor(() => h.probe.max === 2, 5_000)).toBe(true);
      release();
      const report = await pending;
      expect(report.final).toBe("parent-final");
      const result = toolResult(h.bodies.at(-1) ?? {}) as { tasks?: Array<{ status: string }> };
      expect(result.tasks?.map((item) => item.status)).toEqual(["ok", "ok"]);
      await flush();
      expect(h.deliverCalls).toEqual([]);
      expect(h.handle.inbox.ready()).toEqual([]);
      expect(h.outcomes).toHaveLength(2);
    } finally {
      release();
      await h.cleanup();
    }
  });

  test("the resume path stays untouched: an adapter-born child answers the typed refusal", async () => {
    const h = setup({ mode: "resume" });
    try {
      const report = await runTask({
        configPath: h.configPath, cwd: h.cwd, task: "t", env: h.env, runId: h.runId,
        subagents: h.recording, permissionMode: "bypass", approveTool: () => true,
      });
      expect(report.final).toBe("parent-final");
      const result = toolResult(h.bodies.at(-1) ?? {});
      // resume is not wired to the runtime: no live handle, no artifact → typed
      // session_missing, and no new generation was admitted for the resume.
      expect(result?.error).toBe("session_missing");
      expect(String(result?.session_id)).toMatch(new RegExp(`^${h.runId}\\.task\\.`));
      expect(h.operations).toHaveLength(1); // only the original create
      const resumed = h.audit.readAll().filter((event) => event.tipo === "task.resumed");
      expect(resumed).toHaveLength(1);
      expect(resumed[0]?.payload).toMatchObject({ error: "session_missing" });
      await flush();
      expect(h.deliverCalls).toEqual([]);
    } finally {
      await h.cleanup();
    }
  });

  test("without a parent epoch handle, runTask keeps the legacy delegate path", async () => {
    const h = setup({ mode: "single", runId: "r-legacy-1" });
    try {
      const report = await runTask({
        configPath: h.configPath, cwd: h.cwd, task: "t", env: h.env, runId: h.runId,
        permissionMode: "bypass", approveTool: () => true,
      });
      expect(report.final).toBe("parent-final");
      // The legacy child ran its own runSession against the provider...
      expect(h.probe.childSystems).toEqual(["build-agent"]);
      expect(h.operations).toEqual([]); // ...and never touched the runtime
      const result = toolResult(h.bodies.at(-1) ?? {});
      expect(String(result?.session_id)).toMatch(/^r-legacy-1\.task\.[0-9a-f-]{36}$/);
      expect(result?.output).toBe("legacy-child-final");
      // ...with the legacy per-run accounting (`<run>.task.*` entries).
      expect(h.ledger.readAll().some((entry) => entry.run.startsWith("r-legacy-1.task."))).toBe(true);
      expect(h.deliverCalls).toEqual([]);
    } finally {
      await h.cleanup();
    }
  });
});
