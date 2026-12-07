/**
 * Task 10 fix round of #680 (#805): `subagent` is stripped from every
 * child-derived allowlist — the model-facing doors included (handoff target,
 * spawned child, declared child) — so a child can never spawn a grandchild
 * (ADR-0008 amendment, I-01). RED: the declarative base (`childAllowBase`)
 * already strips it, but the model-facing doors do not.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireAgentLock } from "../src/agent-lock";
import { Auditor } from "../src/audit";
import { BUILTIN_TOOLS, runTask } from "../src/core/app";
import { validateConfig, type AstroConfig } from "../src/core/config";
import { Registry, type AgentEntry, type ModelEntry } from "../src/core/registry";
import { runMultiAgentSession, type MultiAgentSessionOptions } from "../src/core/session";
import { Ledger } from "../src/ledger";
import { resetCandidateSnapshots } from "../src/model-choice";
import { createSpawnAgentTool, spawnDeclaredChild, SpawnRegistry, type SpawnedAgent } from "../src/spawn";
import { captureParentExecutionSnapshot, resolveSubagentAgent } from "../src/subagents/catalog";
import type { ParentSubagentRuntime } from "../src/subagents/types";
import { handoffTool } from "../src/tools/handoff";
import { readFileTool } from "../src/tools/read-file";
import { ToolExecutor } from "../src/tools/executor";
import type { CompletionResponse, Provider } from "../src/providers/types";
import type { Tool, ToolContext, ToolResult } from "../src/tools/types";
import { testEnv } from "./setup";

const model: ModelEntry = {
  provider: "openai", id: "gpt-4o-mini", tags: ["writing-code"], context: 128000, status: "active",
  price: { inputPerM: 1, outputPerM: 1, fonte: "t", verificado: false },
};
const resp = (p: Partial<CompletionResponse>): CompletionResponse => ({
  content: "", toolCalls: [], usage: { inputTokens: 10, outputTokens: 5 }, ...p,
});

/** Stand-in for the epoch-gated `subagent` tool: registered, so `defs()` can advertise it. */
const subagentDoor: Tool = {
  manifest: {
    name: "subagent", description: "door", parameters: { type: "object" },
    risk: "medium", permission: "write", class: "read_common",
    timeoutMs: 1000, retryable: false, idempotent: false, sideEffects: "none",
  },
  execute: async (): Promise<ToolResult> => ({ output: "{}" }),
};

function makeRegistry(agents: Record<string, AgentEntry>) {
  return {
    requireAgent(name: string): AgentEntry {
      const a = agents[name];
      if (!a) throw new Error(`agent "${name}" não encontrado`);
      return a;
    },
    getAgent(name: string): AgentEntry | undefined {
      return agents[name];
    },
  };
}

const handoffArgs = (to: string) => JSON.stringify({
  to, task: "write file", objective: "arquivo escrito", decisions: [], constraints: [], next_steps: [],
});

describe("model-facing doors never advertise `subagent` to a child (#805)", () => {
  test("handoff to a named agent: provider tool defs exclude `subagent` (entry agent included)", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "astro-strip-handoff-"));
    const audit = new Auditor(join(cwd, "audit.jsonl"));
    const ledger = new Ledger(join(cwd, "ledger.jsonl"));
    const registry = makeRegistry({
      planner: { model: "openai/gpt-4o-mini", maxSteps: 10, tools: ["handoff", "subagent"] },
      coder: { model: "openai/gpt-4o-mini", maxSteps: 10, tools: ["read_file", "subagent"] },
    });
    const advertised: string[][] = [];
    let call = 0;
    const provider: Provider = {
      complete: async (req) => {
        call++;
        advertised.push((req.tools ?? []).map((t) => t.name));
        if (call === 1) return resp({ toolCalls: [{ id: "c1", name: "handoff", arguments: handoffArgs("coder") }] });
        return resp({ content: "done" });
      },
    };
    const opts: MultiAgentSessionOptions = {
      run: "r1", credentialRef: "OPENAI_API_KEY", quotaDomain: "default",
      cwd, provider, registry,
      baseModel: model,
      baseExecutor: new ToolExecutor({
        tools: [handoffTool, readFileTool, subagentDoor],
        allow: ["handoff", "read_file", "subagent"],
        audit,
      }),
      ledger, audit, baseMaxSteps: 5,
      entryAgent: "planner",
    };
    const result = await runMultiAgentSession(opts, "plan and hand off");
    expect(result.agentsUsed).toEqual(["planner", "coder"]);
    expect(advertised).toHaveLength(2);
    // Every tool except `subagent` keeps its behavior: the entry named agent keeps `handoff`…
    expect(advertised[0]).toEqual(["handoff"]);
    // …and the handoff target keeps `read_file` but never receives `subagent` (RED).
    expect(advertised[1]).toEqual(["read_file"]);
  });

  test("handoff to a spawned child: provider defs exclude `subagent` even when the registry entry carries it", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "astro-strip-spawned-"));
    const audit = new Auditor(join(cwd, "audit.jsonl"));
    const ledger = new Ledger(join(cwd, "ledger.jsonl"));
    const registry = makeRegistry({
      planner: { model: "openai/gpt-4o-mini", maxSteps: 10, tools: ["handoff"] },
    });
    const spawns = new SpawnRegistry();
    const spawned: SpawnedAgent = {
      agent_id: "sub-1", parent_agent_id: "planner",
      candidate: { model: "openai/gpt-4o-mini", tags: ["writing-code"], efficiency: 0, estimated_cost_max_usd: null },
      tools: ["read_file", "subagent"],
      maxRounds: 2, maxTurns: 1, instructions: "", reason: "", createdAt: Date.now(),
    };
    spawns.add(spawned);
    const advertised: string[][] = [];
    let call = 0;
    const provider: Provider = {
      complete: async (req) => {
        call++;
        advertised.push((req.tools ?? []).map((t) => t.name));
        if (call === 1) return resp({ toolCalls: [{ id: "c1", name: "handoff", arguments: handoffArgs("sub-1") }] });
        return resp({ content: "done" });
      },
    };
    const opts: MultiAgentSessionOptions = {
      run: "r1", credentialRef: "OPENAI_API_KEY", quotaDomain: "default",
      cwd, provider, registry,
      baseModel: model,
      baseExecutor: new ToolExecutor({
        tools: [handoffTool, readFileTool, subagentDoor],
        allow: ["handoff", "read_file", "subagent"],
        audit,
      }),
      ledger, audit, baseMaxSteps: 5,
      entryAgent: "planner",
      spawns,
    };
    const result = await runMultiAgentSession(opts, "delegue");
    expect(result.agentsUsed).toEqual(["planner", "sub-1"]);
    expect(advertised).toHaveLength(2);
    // The spawned child keeps `read_file` and loses both recursion doors (RED on `subagent`).
    expect(advertised[1]).toEqual(["read_file"]);
    expect(advertised[1]).not.toContain("spawn_agent");
  });
});

describe("spawned child allowlist never contains `subagent` (#805)", () => {
  function config(): AstroConfig {
    return validateConfig({
      providers: { p1: { kind: "openai-compat", baseUrl: "http://p1/v1", credentialRef: "KEY1" } },
      models: [
        { provider: "p1", id: "m1", tags: ["writing-code", "tools"], context: 8192, efficiency: 0.5,
          capabilities: { tools: true }, price: { inputPerM: 1, outputPerM: 1, fonte: "t", verificado: false } },
      ],
      agent: { model: "p1/m1", maxSteps: 5, tools: ["handoff", "read_file", "subagent"] },
      paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
    });
  }

  function setup() {
    const cwd = mkdtempSync(join(tmpdir(), "astro-strip-spawn-"));
    const cfg = config();
    const ledger = new Ledger(join(cwd, "ledger.jsonl"));
    const audit = new Auditor(join(cwd, "audit.jsonl"));
    const registry = new Registry(cfg);
    const spawns = new SpawnRegistry();
    writeFileSync(join(cwd, "AGENTS.md"), "Instruções do projeto");
    const tool = createSpawnAgentTool({ config: cfg, registry, ledger, audit, cwd, spawns, enabled: true });
    const ctx: ToolContext = { cwd, run: "r1", agent: "planner", allow: ["handoff", "read_file", "subagent"], maxSteps: 3 };
    return { cwd, cfg, ledger, audit, registry, spawns, tool, ctx };
  }

  beforeEach(() => resetCandidateSnapshots());

  test("spawn_agent with tools:['subagent', ...] registers a child without it", async () => {
    const { spawns, tool, ctx } = setup();
    const result = await tool.execute({ need: "writing-code", task: "a", tools: ["subagent", "read_file"] }, ctx);
    expect(result.isError).toBe(false);
    // RED: the registry entry (and the handoff-derived agent entry) carries `subagent`.
    expect(spawns.get("sub-1")?.tools).toEqual(["read_file"]);
    expect(spawns.toAgentEntry(spawns.get("sub-1")!, "sys").tools).toEqual(["read_file"]);
  });

  test("spawn_agent without tools defaults to the parent allow, still without `subagent`", async () => {
    const { spawns, tool, ctx } = setup();
    const result = await tool.execute({ need: "writing-code", task: "b" }, ctx);
    expect(result.isError).toBe(false);
    expect(spawns.get("sub-1")?.tools).toEqual(["handoff", "read_file"]);
  });

  test("declared-child spawn strips inherited `subagent` (parent allow and request both carry it)", () => {
    const cwd = mkdtempSync(join(tmpdir(), "astro-strip-declared-"));
    const cfg = config();
    const ledger = new Ledger(join(cwd, "ledger.jsonl"));
    const audit = new Auditor(join(cwd, "audit.jsonl"));
    const registry = new Registry(cfg);
    const spawns = new SpawnRegistry();
    acquireAgentLock(ledger, audit, {
      run: "r1", agent_id: "planner", session_id: "r1", provider: "p1", credentialRef: "KEY1", accountRef: "KEY1",
    });
    const deps = { config: cfg, registry, ledger, audit, cwd, spawns, enabled: true };
    const parent = { run: "r1", agent: "planner", allow: ["handoff", "read_file", "subagent", "task", "spawn_agent"], maxSteps: 3 };
    spawnDeclaredChild(deps, parent, {
      agent: "scout",
      model: { model: "p1/m1", tags: ["writing-code", "tools"], efficiency: 0.5, estimated_cost_max_usd: null },
      tools: ["read_file", "subagent", "task", "spawn_agent"],
      maxRounds: 2,
      instructions: "",
    });
    // RED: `task`/`spawn_agent` are stripped at the declarative door, `subagent` is not.
    expect(spawns.get("sub-1")?.tools).toEqual(["read_file"]);
  });
});

describe("runTask multi-agent path: named agents and declared children never get `subagent` (#805)", () => {
  test("entry named agent defs and the declared child's defs exclude `subagent` end to end", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "astro-strip-app-"));
    const configPath = join(cwd, "astro.config.json");
    const advertised: string[][] = [];
    let call = 0;
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { tools?: Array<{ function?: { name: string } }> };
        call++;
        advertised.push((body.tools ?? []).map((t) => t.function?.name ?? "?"));
        if (call === 1) {
          return Response.json({
            choices: [{ message: { content: "", tool_calls: [{ id: "h1", type: "function",
              function: { name: "handoff", arguments: handoffArgs("sub-1") } }] } }],
            usage: { prompt_tokens: 1, completion_tokens: 1 },
          });
        }
        return Response.json({ choices: [{ message: { content: "done" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
      },
    });
    try {
      const tools = ["handoff", "spawn_agent", "read_file", "subagent"];
      writeFileSync(configPath, JSON.stringify({
        providers: { p: { kind: "openai-compat", baseUrl: `http://127.0.0.1:${server.port}/v1`, credentialRef: "KEY" } },
        models: [{ provider: "p", id: "m1", tags: ["writing-code", "tools"], context: 8192, capabilities: { tools: true } }],
        agent: { model: "p/m1", maxSteps: 4, tools },
        agents: {
          planner: { model: "p/m1", maxSteps: 4, tools },
          scout: { model: "p/m1", tools: ["read_file", "subagent"], when: { tags: ["tools"] } },
        },
        paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
      }));
      const handle = {
        execute: async () => ({ isError: true, code: "session_missing", status: "failed", truncated: false, error: "" }),
      } as unknown as ParentSubagentRuntime;
      const report = await runTask({ configPath, cwd, task: "turn", env: testEnv({ KEY: "k" }), subagents: handle });
      expect(report.final).toBe("done");
      expect(advertised.length).toBe(2);
      // The entry named agent keeps every declared tool except `subagent` (RED).
      expect(advertised[0]).toContain("handoff");
      expect(advertised[0]).toContain("read_file");
      expect(advertised[0]).not.toContain("subagent");
      // The declared child (sub-1) keeps `read_file` and never receives `subagent`.
      expect(advertised[1]).toEqual(["read_file"]);
    } finally {
      server.stop(true);
    }
  });
});

describe("runtime generations keep their narrowed catalog scope (#805 no-regression)", () => {
  test("a parent snapshot carrying `subagent` still resolves to the trusted BUILTIN-only scope", () => {
    const cwd = mkdtempSync(join(tmpdir(), "astro-strip-catalog-"));
    const role = ["read_file", "grep", "glob", "list_dir", "git_status", "git_diff", "lsp"];
    const parent = captureParentExecutionSnapshot({
      run: "parent-run", agent: "main", cwd, model: "p/m1",
      allow: [...role, "subagent"],
      ceiling: [...role, "subagent"],
      permission: "full", permissionMode: "bypass", maxSteps: 3, maxTurns: 20, maxRoundsPerTurn: 20,
      approvalTimeoutMs: 1_000, outputLimitTokens: 1_000,
      protectedPaths: [], secretEnvNames: [], allowCritical: [], allowSensitive: [],
      paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
      shell: { mode: "off", sandbox: false, rules: [], approvals: [] },
    });
    const resolved = resolveSubagentAgent("general", { parent, tools: BUILTIN_TOOLS, getAgent: () => undefined });
    expect(resolved.tools).toEqual(role);
    expect(resolved.tools).not.toContain("subagent");
    expect(resolved.execution.allow).toEqual(role);
    expect(resolved.execution.allow).not.toContain("subagent");
  });
});
