import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auditor } from "../src/audit";
import { Ledger } from "../src/ledger";
import type { HandoffDraft } from "../src/handoff/types";
import { ProviderError, type CompletionRequest, type CompletionResponse, type Provider } from "../src/providers/types";
import type { AgentEntry, ModelEntry } from "../src/core/registry";
import { runMultiAgentSession, runSession, type MultiAgentSessionOptions, type SessionOptions } from "../src/core/session";
import { ToolExecutor } from "../src/tools/executor";
import { handoffTool } from "../src/tools/handoff";
import type { Tool } from "../src/tools/types";
import { statusLine } from "../src/chat/repl";
import type { TurnResult } from "../src/chat/agent-session";

/** PL-7 (#668): served models that actually answered primary completions. */

const modelA: ModelEntry = { provider: "pa", id: "a1", tags: ["writing-code"], context: 128_000, status: "active" };
const modelB: ModelEntry = { provider: "pb", id: "b1", tags: ["writing-code"], context: 128_000, status: "active" };
const modelC: ModelEntry = { provider: "pc", id: "c1", tags: ["writing-code"], context: 128_000, status: "active" };

const resp = (p: Partial<CompletionResponse>): CompletionResponse => ({
  content: "", toolCalls: [], usage: { inputTokens: 10, outputTokens: 5 }, ...p,
});

const dir = () => mkdtempSync(join(tmpdir(), "astro-pl7-"));

const noopTool = (): Tool => ({
  manifest: {
    name: "noop", description: "noop tool", parameters: {}, risk: "low", permission: "read_file",
    timeoutMs: 1000, retryable: false, idempotent: true, sideEffects: "none", class: "read_common",
  },
  execute: async () => ({ output: "x", isError: false }),
});

const noopCall = { id: "c1", name: "noop", arguments: "{}" };

function setup(script: CompletionResponse[], model: ModelEntry = modelA) {
  const cwd = dir();
  const requests: CompletionRequest[] = [];
  let i = 0;
  const provider: Provider = { complete: async (req) => { requests.push(req); return script[i++] ?? resp({ content: "" }); } };
  const audit = new Auditor(join(cwd, "audit.jsonl"));
  const ledger = new Ledger(join(cwd, "ledger.jsonl"));
  const opts: SessionOptions = {
    run: "r1", agent: "default", credentialRef: "K", quotaDomain: "d",
    cwd, provider, model,
    executor: new ToolExecutor({ approveTool: () => true, tools: [noopTool()], allow: ["noop"], audit }),
    ledger, audit, maxSteps: 5,
  };
  return { cwd, opts, requests, audit, ledger };
}

const draft: HandoffDraft = {
  task: "implementar login", objective: "ter login funcionando",
  decisions: ["usar sessão"], constraints: ["sem dependência"], next_steps: ["testar"],
};
const handoffCall = (to: string) => ({ id: "c1", name: "handoff", arguments: JSON.stringify({ to, ...draft }) });

function multiOpts(list: Record<string, AgentEntry>, provider: Provider, cwd = dir(), entryAgent = "a"): MultiAgentSessionOptions {
  const audit = new Auditor(join(cwd, "audit.jsonl"));
  const registry = {
    requireAgent: (n: string) => list[n] as AgentEntry,
    getAgent: (n: string) => list[n],
    listAgentNames: () => Object.keys(list),
    resolveModel: (agent: AgentEntry) => (agent.model === "pa/a1" ? modelA : agent.model === "pb/b1" ? modelB : modelC),
  };
  return {
    run: "r1", credentialRef: "K", quotaDomain: "d", cwd, provider, registry, baseModel: modelA,
    baseExecutor: new ToolExecutor({ approveTool: () => true, tools: [handoffTool], allow: ["handoff"], audit }),
    ledger: new Ledger(join(cwd, "ledger.jsonl")), audit, baseMaxSteps: 10, entryAgent,
  };
}

const turnResultOf = (servedModels: string[]): TurnResult => ({
  final: "ok", model: "p/m1", steps: 1, tokensIn: 10, tokensOut: 5, costUsd: null,
  totalTokensIn: 10, totalTokensOut: 5, totalCostUsd: null,
  contextTokens: 15, contextLimit: 100, contextRatio: 0.15, warning: false, trimmed: false,
  servedModels, // PL-7: required on TurnResult (RED until it lands)
});

describe("PL-7 (#668): served models de completions primárias", () => {
  test("collects ordered primary served identities", async () => {
    // Direct: the requested model itself answered.
    const direct = setup([resp({ content: "ok" })]);
    const rDirect = await runSession(direct.opts, "oi");
    expect(rDirect.servedModels).toEqual(["pa/a1"]);

    // Routed/fallback: the response carries the effective provider/model that served.
    const routed = setup([resp({ content: "ok", provider: "pb", model: "b1" })]);
    routed.opts.resolveIdentity = (provider, model) => provider === "pb"
      ? { provider: "pb", model, quotaDomain: "d", credentialRef: "K2" }
      : undefined;
    const rRouted = await runSession(routed.opts, "oi");
    expect(rRouted.servedModels).toEqual(["pb/b1"]);

    // Ordered, deduplicated across steps: pa/a1 (tool step) then pb/b1 (final step).
    const ordered = setup([
      resp({ toolCalls: [noopCall], provider: "pa", model: "a1" }),
      resp({ content: "ok", provider: "pb", model: "b1" }),
    ]);
    const rOrdered = await runSession(ordered.opts, "oi");
    expect(rOrdered.servedModels).toEqual(["pa/a1", "pb/b1"]);

    // Repeated same identity is collected once.
    const dedup = setup([
      resp({ toolCalls: [noopCall], provider: "pa", model: "a1" }),
      resp({ content: "ok", provider: "pa", model: "a1" }),
    ]);
    const rDedup = await runSession(dedup.opts, "oi");
    expect(rDedup.servedModels).toEqual(["pa/a1"]);

    // A→B→A handoff in the same loop: A, B (ordered, deduplicated).
    let aCalls = 0;
    const provider: Provider = {
      complete: async (req) => {
        if (req.model === "a1") {
          aCalls++;
          return aCalls === 1
            ? resp({ toolCalls: [handoffCall("b")], provider: "pa", model: "a1" })
            : resp({ content: "fim", provider: "pa", model: "a1" });
        }
        return resp({ toolCalls: [handoffCall("a")], provider: "pb", model: "b1" });
      },
    };
    const list: Record<string, AgentEntry> = {
      a: { model: "pa/a1", maxSteps: 5, tools: ["handoff"] },
      b: { model: "pb/b1", maxSteps: 5, tools: ["handoff"] },
    };
    const multi = await runMultiAgentSession(multiOpts(list, provider), "plano");
    expect(multi.final).toBe("fim");
    expect(multi.servedModels).toEqual(["pa/a1", "pb/b1"]);
  });

  test("failed and auxiliary completions are excluded", async () => {
    // Failed primary attempt (no tokens streamed) → fallback destination serves:
    // only the identity that actually answered is collected.
    const failing: Provider = { complete: async () => { throw new ProviderError("outage", "primary down"); } };
    const serving: Provider = { complete: async () => resp({ content: "ok", provider: "pb", model: "b1" }) };
    const wrapper: Provider = {
      complete: async (req, signal) => {
        try {
          return await failing.complete(req, signal);
        } catch (error) {
          if (error instanceof ProviderError && error.errClass === "outage") {
            const served = await serving.complete(req, signal);
            return { ...served, provider: "pb", model: served.model ?? req.model };
          }
          throw error;
        }
      },
    };
    const failedFirst = setup([resp({})]);
    failedFirst.opts.provider = wrapper;
    const rFailed = await runSession(failedFirst.opts, "oi");
    expect(rFailed.servedModels).toEqual(["pb/b1"]);

    // Incomplete stream: tokens were delivered, then the call died. The judge is
    // fail-safe, so the run succeeds — and the partial stream adds no identity.
    let streamed = false;
    const partial = setup([resp({ content: "final", provider: "pa", model: "a1" })]);
    const inner = partial.opts.provider;
    partial.opts.provider = {
      complete: async (req, signal) => {
        const response = await inner.complete(req, signal);
        if (req.purpose === "cheap") {
          streamed = true;
          req.onToken?.("partial");
          throw new ProviderError("outage", "stream morreu no meio");
        }
        return response;
      },
    };
    partial.opts.judge = "on";
    const rPartial = await runSession(partial.opts, "oi");
    expect(streamed).toBe(true);
    expect(rPartial.final).toBe("final");
    expect(rPartial.servedModels).toEqual(["pa/a1"]);
    expect(partial.ledger.readAll().map((entry) => entry.model)).toEqual(["a1"]);

    // Compaction summarize is auxiliary: excluded from servedModels, but keeps
    // its own identity in the ledger.
    const compacting = setup([resp({ content: "ok", provider: "pa", model: "a1" })], { ...modelA, context: 24_000 });
    compacting.opts.provider = {
      complete: async (req) => req.model === "sum-1"
        ? resp({ content: "resumo", provider: "pa", model: "sum-1" })
        : resp({ content: "ok", provider: "pa", model: "a1" }),
    };
    // CMP-13: the dedicated summary model is resolved through the registry by
    // `provider/id`; the same provider keeps the active provider instance.
    compacting.opts.resolveModel = (ref) => ref === "pa/sum-1"
      ? { provider: "pa", id: "sum-1", tags: ["fast"], context: 8_000, status: "active" }
      : undefined;
    compacting.opts.compaction = { buffer: null, summaryModel: "pa/sum-1" };
    compacting.opts.history = [
      { role: "user", content: "a".repeat(40_000) },
      { role: "assistant", content: "b".repeat(40_000) },
    ];
    const rCompact = await runSession(compacting.opts, "tarefa");
    expect(rCompact.servedModels).toEqual(["pa/a1"]);
    expect(compacting.ledger.readAll().some((entry) => entry.model === "sum-1")).toBe(true);

    // spawn_agent child runs its own loop: excluded from the parent's list and
    // keeping only its own ledger identity.
    const cwd = dir();
    const audit = new Auditor(join(cwd, "audit.jsonl"));
    const ledger = new Ledger(join(cwd, "ledger.jsonl"));
    const childProvider: Provider = { complete: async () => resp({ content: "child done", provider: "pc", model: "c1" }) };
    let childServed: string[] | undefined;
    const spawnTool: Tool = {
      manifest: {
        name: "spawn_agent", description: "spawn a child", parameters: {}, risk: "low", permission: "read_file",
        timeoutMs: 60_000, retryable: false, idempotent: false, sideEffects: "process", class: "read_common",
      },
      execute: async () => {
        const child = await runSession({
          run: "r1.task.child1", agent: "child1", credentialRef: "K", quotaDomain: "d", cwd,
          provider: childProvider, model: modelC,
          executor: new ToolExecutor({ approveTool: () => true, tools: [], allow: [], audit }),
          ledger, audit, maxSteps: 3,
        }, "tarefa filho");
        childServed = child.servedModels;
        return { output: child.final, isError: false };
      },
    };
    let parentCalls = 0;
    const parentProvider: Provider = {
      complete: async () => parentCalls++ === 0
        ? resp({ toolCalls: [{ id: "c1", name: "spawn_agent", arguments: "{}" }], provider: "pa", model: "a1" })
        : resp({ content: "ok", provider: "pa", model: "a1" }),
    };
    const opts = multiOpts({ a: { model: "pa/a1", maxSteps: 5, tools: ["spawn_agent"] } }, parentProvider, cwd);
    opts.baseExecutor = new ToolExecutor({ approveTool: () => true, tools: [spawnTool], allow: ["spawn_agent"], audit });
    const rParent = await runMultiAgentSession(opts, "tarefa");
    expect(rParent.servedModels).toEqual(["pa/a1"]);
    expect(childServed).toEqual(["pc/c1"]);
    const childEntries = opts.ledger.readAll().filter((entry) => entry.run === "r1.task.child1");
    expect(childEntries.length).toBeGreaterThan(0);
    expect(childEntries.every((entry) => entry.provider === "pc" && entry.model === "c1")).toBe(true);
  });

  test("served model surfaces preserve requested model and suppress unsafe identities", async () => {
    // Runtime-built canary: opaque hex is unsafe by the safe-identifier rules.
    const canary = randomBytes(20).toString("hex");

    // Unsafe served identity: suppressed at collection, never copied into results.
    const unsafe = setup([resp({ content: "ok", provider: "pa", model: `m-${canary}` })]);
    const rUnsafe = await runSession(unsafe.opts, "oi");
    expect(rUnsafe.servedModels).toEqual([]);
    expect(JSON.stringify(rUnsafe)).not.toContain(canary);

    // Safe + unsafe mix: only the safe identity survives, in order.
    const mixed = setup([
      resp({ toolCalls: [noopCall], provider: "pa", model: "a1" }),
      resp({ content: "ok", provider: "pa", model: `x-${canary}` }),
    ]);
    const rMixed = await runSession(mixed.opts, "oi");
    expect(rMixed.servedModels).toEqual(["pa/a1"]);
    expect(JSON.stringify(rMixed)).not.toContain(canary);

    // REPL status surface: requested model stays, served list renders short (one)
    // and multi (ordered), unsafe identities never reach the renderer.
    const one = statusLine(turnResultOf(["q/b1"]));
    expect(one).toContain("[p/m1]");
    expect(one).toContain("q/b1");
    const many = statusLine(turnResultOf(["q/b1", "r/c1"]));
    expect(many).toContain("[p/m1]");
    expect(many).toContain("q/b1");
    expect(many).toContain("r/c1");
    expect(many.indexOf("q/b1")).toBeLessThan(many.indexOf("r/c1"));
    const dirty = statusLine(turnResultOf([`x-${canary}`, "q/b1"]));
    expect(dirty).toContain("q/b1");
    expect(dirty).not.toContain(canary);
    expect(statusLine(turnResultOf(["q/b1"])).startsWith("[p/m1]")).toBe(true);
  });
});
