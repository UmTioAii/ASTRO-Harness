/**
 * Task 9 of #680 (#773, spec §4/§5): subagent epoch lifecycle on the session
 * surfaces, centralized structural persistence filtering of `subagent` tool
 * calls/results (prompt canaries) and the handoff refusal guards.
 *
 * RED: `src/subagents/persistence.ts` does not exist yet, and
 * `AgentSession.clear/resume` are still synchronous and ignore
 * `AgentSessionOptions.subagents`, so the lifecycle/persistence guards below
 * fail — the failing run is the RED evidence for the PR.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auditor } from "../src/audit";
import { AgentSession, type SessionSnapshot } from "../src/chat/agent-session";
import { exportSession, renderMarkdown } from "../src/chat/export";
import { compactSession } from "../src/compaction/engine";
import type { ChatMessage } from "../src/providers/types";
import { createParentInbox } from "../src/subagents/delivery";
import {
  createSubagentRuntime,
  type ChildGeneration,
  type ChildTurn,
  type OpenGenerationRequest,
  type ParentSubagentHandle,
  type SubagentRuntime,
} from "../src/subagents/runtime";
import { xmlSafeJson, type ParentSubagentRuntime, type SubagentResult } from "../src/subagents/types";
import { testEnv } from "./setup";

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const CANARY_PROMPT = "CANARY-Prompt-7f3a9-segredo";
const CANARY_OUTPUT = "CANARY-Output-9b1c2";
const CANARY_NOTIFY = "CANARY-Notify-4d5e6";
const CANARY_DESC = "CANARY-Desc-1a2b3";
const CANARIES = [CANARY_PROMPT, CANARY_OUTPUT, CANARY_NOTIFY, CANARY_DESC];

const dir = () => mkdtempSync(join(tmpdir(), "astro-t773-"));
const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

function makeSession(extra: Record<string, unknown> = {}): { cwd: string; session: AgentSession } {
  const cwd = dir();
  const configPath = join(cwd, "astro.config.json");
  writeFileSync(configPath, JSON.stringify({
    providers: { p: { kind: "openai-compat", baseUrl: "http://127.0.0.1:1/v1", credentialRef: "KEY" } },
    models: [{ provider: "p", id: "m1", tags: ["writing-code"], context: 8192, price: { inputPerM: 1, outputPerM: 1, fonte: "t", verificado: false } }],
    agent: { model: "p/m1", maxSteps: 3, tools: [] },
    paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
  }));
  return { cwd, session: new AgentSession({ configPath, cwd, env: testEnv({ KEY: "k" }), systemPrompt: "sys", ...extra }) };
}

const baseSnapshot = (): SessionSnapshot => ({
  id: "s0",
  startedAt: "2026-12-02T00:00:00.000Z",
  model: "p/m1",
  messages: [{ role: "user", content: "olá" }],
  turns: 1,
  tokensIn: 1,
  tokensOut: 1,
  costUsd: 0,
});

/** One canary per surface: create+continue args, settled/active results, wait/cancel and a notification envelope. */
const canarySnapshot = (): SessionSnapshot => ({
  ...baseSnapshot(),
  messages: [
    { role: "user", content: "delegate" },
    {
      role: "assistant",
      content: "",
      toolCalls: [
        { id: "s1", name: "subagent", arguments: JSON.stringify({ agent: "coder", description: CANARY_DESC, prompt: CANARY_PROMPT, background: true }) },
        { id: "s2", name: "subagent", arguments: JSON.stringify({ sessionID: "sub-1", prompt: CANARY_PROMPT, generation: 2, background: false, timeoutMs: 5000 }) },
        { id: "s3", name: "subagent", arguments: JSON.stringify({ action: "wait", sessionID: "sub-1", timeoutMs: 1000 }) },
        { id: "s4", name: "subagent", arguments: JSON.stringify({ action: "cancel", sessionID: "sub-1" }) },
        { id: "r1", name: "read_file", arguments: JSON.stringify({ path: "README.md" }) },
      ],
    },
    { role: "tool", content: xmlSafeJson({ isError: false, sessionID: "sub-1", generation: 1, status: "completed", truncated: false, output: CANARY_OUTPUT }), toolCallId: "s1" },
    { role: "tool", content: xmlSafeJson({ isError: true, code: "child_failed", sessionID: "sub-1", generation: 2, status: "failed", truncated: false, error: CANARY_OUTPUT }), toolCallId: "s2" },
    { role: "tool", content: xmlSafeJson({ isError: false, sessionID: "sub-1", generation: 1, status: "running" }), toolCallId: "s3" },
    { role: "tool", content: xmlSafeJson({ isError: false, sessionID: "sub-1", generation: 1, status: "cancelled", truncated: true, output: CANARY_OUTPUT, queuedFollowUpDropped: true }), toolCallId: "s4" },
    { role: "tool", content: "file-ok", toolCallId: "r1" },
    { role: "user", content: `wake: <background-result>${xmlSafeJson({ isError: false, sessionID: "sub-1", generation: 3, status: "completed", truncated: false, output: CANARY_NOTIFY })}</background-result>` },
  ],
});

class FakeHandle {
  closed = 0;
  readonly inbox = createParentInbox("fake-parent");
  constructor(readonly parentSessionID: string) {}
  execute(): Promise<SubagentResult> {
    return Promise.resolve({ isError: true, code: "session_missing", status: "failed", truncated: false, error: "" });
  }
  close(): Promise<void> {
    this.closed += 1;
    return Promise.resolve();
  }
}

class FakeRuntime implements SubagentRuntime {
  readonly handles: FakeHandle[] = [];
  openParent(input: { parentSessionID: string; deliver: (outcome: SubagentResult) => void }): ParentSubagentHandle {
    const handle = new FakeHandle(input.parentSessionID);
    this.handles.push(handle);
    return handle;
  }
  async close(): Promise<void> {
    for (const handle of this.handles) await handle.close();
  }
}

describe("epoch lifecycle on AgentSession (#773, spec §5)", () => {
  test("constructor opens the epoch; clear/resume close and restart it without reconstruction", async () => {
    const runtime = new FakeRuntime();
    const { session: chat } = makeSession({ subagents: runtime });
    try {
      expect(runtime.handles).toHaveLength(1);
      expect(runtime.handles[0]!.parentSessionID).toBe(chat.id);

      await chat.clear();
      expect(runtime.handles).toHaveLength(2);
      expect(runtime.handles[0]!.closed).toBe(1);
      expect(runtime.handles[1]!.parentSessionID).toBe(chat.id);

      await chat.resume(baseSnapshot());
      expect(runtime.handles).toHaveLength(3);
      expect(runtime.handles[1]!.closed).toBe(1);
      expect(runtime.handles[2]!.parentSessionID).toBe(chat.id);

      // Idempotent: repeated clears are safe and every old epoch closes exactly once.
      await chat.clear();
      await chat.clear();
      expect(runtime.handles).toHaveLength(5);
      expect(runtime.handles[2]!.closed).toBe(1);
      expect(runtime.handles[3]!.closed).toBe(1);
      expect(runtime.handles[4]!.closed).toBe(0);
      expect(chat.snapshot().messages.map((m) => m.role)).toEqual(["system"]);
    } finally {
      chat.close();
    }
  });

  test("without the runtime hook, async clear/resume stay inert", async () => {
    const { session: chat } = makeSession();
    try {
      await chat.clear();
      await chat.resume(baseSnapshot());
      expect(chat.snapshot().messages.map((m) => m.content)).toEqual(["sys", "olá"]);
    } finally {
      chat.close();
    }
  });
});

describe("centralized persistence filter (#773, spec §5/§6)", () => {
  test("resume+snapshot keep only ID/generation/promptHash/delivery metadata", async () => {
    const { session: chat } = makeSession();
    try {
      await chat.resume(canarySnapshot());
      const snap = chat.snapshot();
      const json = JSON.stringify(snap);
      for (const canary of CANARIES) expect(json).not.toContain(canary);
      expect(json).toContain("sub-1");
      expect(json).toContain(sha256(CANARY_PROMPT)); // promptHash survives, free prompt never does

      const assistant = snap.messages.find((m) => m.role === "assistant")!;
      const calls = Object.fromEntries((assistant.toolCalls ?? []).map((c) => [c.id, JSON.parse(c.arguments) as Record<string, unknown>]));
      expect(calls.s1).toEqual({ agent: "coder", background: true, promptHash: sha256(CANARY_PROMPT) });
      expect(calls.s2).toEqual({ sessionID: "sub-1", generation: 2, background: false, timeoutMs: 5000, promptHash: sha256(CANARY_PROMPT) });
      expect(calls.s3).toEqual({ action: "wait", sessionID: "sub-1", timeoutMs: 1000 });
      expect(calls.s4).toEqual({ action: "cancel", sessionID: "sub-1" });
      expect(calls.r1).toEqual({ path: "README.md" }); // non-subagent calls are untouched

      const subagentIds = new Set(["s1", "s2", "s3", "s4"]);
      const results = new Map(
        snap.messages
          .filter((m) => m.role === "tool" && m.toolCallId !== undefined && subagentIds.has(m.toolCallId))
          .map((m) => [m.toolCallId, JSON.parse(m.content) as Record<string, unknown>]),
      );
      expect(results.get("s1")).toEqual({ isError: false, sessionID: "sub-1", generation: 1, status: "completed", truncated: false });
      expect(results.get("s2")).toEqual({ isError: true, code: "child_failed", sessionID: "sub-1", generation: 2, status: "failed", truncated: false });
      expect(results.get("s3")).toEqual({ isError: false, sessionID: "sub-1", generation: 1, status: "running" });
      expect(results.get("s4")).toEqual({ isError: false, sessionID: "sub-1", generation: 1, status: "cancelled", truncated: true, queuedFollowUpDropped: true });
      expect(snap.messages.find((m) => m.toolCallId === "r1")!.content).toBe("file-ok");

      const wake = snap.messages.find((m) => m.content.includes("background-result"))!;
      const inner = wake.content.match(/<background-result>([\s\S]*)<\/background-result>/)![1]!;
      expect(JSON.parse(inner)).toEqual({ isError: false, sessionID: "sub-1", generation: 3, status: "completed", truncated: false });
    } finally {
      chat.close();
    }
  });

  test("transient alone is insufficient: the filter is structural, not flag-based", async () => {
    const { session: chat } = makeSession();
    try {
      // `ToolResult.transient` never reaches the persisted message; even a
      // payload carrying the flag inline must lose its output, and unknown
      // keys are dropped instead of spread.
      const snapshot = canarySnapshot();
      snapshot.messages = snapshot.messages.map((m) => m.role === "tool" && m.toolCallId === "s1"
        ? { ...m, content: xmlSafeJson({ isError: false, sessionID: "sub-1", generation: 1, status: "completed", truncated: false, output: CANARY_OUTPUT, transient: true }) }
        : m);
      await chat.resume(snapshot);
      const json = JSON.stringify(chat.snapshot());
      expect(json).not.toContain(CANARY_OUTPUT);
      expect(json).not.toContain("transient");
      // A create call with no flag at all still loses the free prompt text.
      expect(json).not.toContain(CANARY_PROMPT);
      expect(json).toContain(sha256(CANARY_PROMPT));
    } finally {
      chat.close();
    }
  });

  test("filterSubagentMessages covers every variant, both modes and notification envelopes", async () => {
    const { filterSubagentMessages } = await import("../src/subagents/persistence");
    const filtered = filterSubagentMessages(canarySnapshot().messages);
    const json = JSON.stringify(filtered);
    for (const canary of CANARIES) expect(json).not.toContain(canary);
    expect(json).toContain("sub-1");
    // Malformed subagent payloads fail closed to a stable code-only envelope.
    const bad = filterSubagentMessages([
      { role: "assistant", content: "", toolCalls: [{ id: "s9", name: "subagent", arguments: "not-json" }] },
      { role: "tool", content: "plain error text", toolCallId: "s9" },
    ]);
    expect(JSON.parse(bad[0]!.toolCalls![0]!.arguments)).toEqual({});
    expect(JSON.parse(bad[1]!.content)).toMatchObject({ isError: true, code: "child_failed", status: "failed", truncated: false });
    expect(JSON.parse(bad[1]!.content)).not.toHaveProperty("error");
  });

  test("export never writes a canary (renderMarkdown + exportSession)", () => {
    const md = renderMarkdown(canarySnapshot());
    for (const canary of CANARIES) expect(md).not.toContain(canary);
    expect(md).toContain("sub-1");
    expect(md).toContain("subagent");
    const cwd = dir();
    const path = exportSession(canarySnapshot(), cwd);
    const written = readFileSync(path, "utf8");
    for (const canary of CANARIES) expect(written).not.toContain(canary);
    expect(written).toContain("sub-1");
  });

  test("compaction never leaks a canary into the summary or the persisted artifact", async () => {
    const filler: ChatMessage[] = [];
    for (let i = 0; i < 12; i++) filler.push({ role: "user", content: `old-${i}-` + "x".repeat(3000) });
    const messages: ChatMessage[] = [
      { role: "system", content: "sys" },
      ...filler,
      { role: "assistant", content: "", toolCalls: [{ id: "s1", name: "subagent", arguments: JSON.stringify({ agent: "coder", description: CANARY_DESC, prompt: CANARY_PROMPT, background: true }) }] },
      { role: "tool", content: xmlSafeJson({ isError: false, sessionID: "sub-3", generation: 1, status: "completed", truncated: false, output: CANARY_OUTPUT }), toolCallId: "s1" },
      { role: "user", content: "final task" },
    ];
    let summarized: ChatMessage[] = [];
    const result = await compactSession({
      run: "r1",
      messages,
      window: 2000,
      buffer: 500,
      summarize: async (ms) => {
        summarized = [...ms];
        return "resumo";
      },
    });
    const artifactJson = JSON.stringify(result.artifact);
    const summaryJson = JSON.stringify(summarized);
    const compactedJson = JSON.stringify(result.messages);
    for (const canary of [CANARY_PROMPT, CANARY_OUTPUT, CANARY_DESC]) {
      expect(artifactJson).not.toContain(canary);
      expect(summaryJson).not.toContain(canary);
      expect(compactedJson).not.toContain(canary);
    }
  });
});

describe("persisted subagent field shape validation (#773 fix round, spec §5 fail-closed)", () => {
  // A model-emitted `subagent` call with malformed arguments is appended to the
  // assistant message before schema validation and survives as `invalid_request`,
  // so the persistence filter itself must drop any allowlisted key whose value
  // does not match its closed shape (object, array, wrong type, overlong or
  // free-text string). RED: the verbatim allowlist keeps all of these.
  const SHAPE_CANARY = "CANARY-SHAPE-773";

  test("call arguments: malformed shapes under allowlisted keys are dropped, well-formed survive", async () => {
    const { filterSubagentCallArguments } = await import("../src/subagents/persistence");
    const malformed: Record<string, unknown> = {
      action: SHAPE_CANARY, // free text, not a closed action
      sessionID: { note: SHAPE_CANARY }, // nested object
      agent: [SHAPE_CANARY], // array
      generation: SHAPE_CANARY, // string, not an integer
      background: SHAPE_CANARY, // string, not a boolean
      timeoutMs: { ms: SHAPE_CANARY }, // object
      promptHash: SHAPE_CANARY, // not a 64-char hex hash
    };
    const filtered = JSON.parse(filterSubagentCallArguments(JSON.stringify(malformed))) as Record<string, unknown>;
    expect(filtered).toEqual({});
    for (const key of Object.keys(malformed)) expect(filtered).not.toHaveProperty(key);
    // Overlong (>64) and empty IDs, and non-integer numbers, are malformed too.
    expect(JSON.parse(filterSubagentCallArguments(JSON.stringify({ sessionID: "x".repeat(65) })))).toEqual({});
    expect(JSON.parse(filterSubagentCallArguments(JSON.stringify({ agent: "" })))).toEqual({});
    expect(JSON.parse(filterSubagentCallArguments(JSON.stringify({ generation: 1.5 })))).toEqual({});
    expect(JSON.parse(filterSubagentCallArguments(JSON.stringify({ timeoutMs: "5000" })))).toEqual({});
    // Mixed payload: malformed keys dropped, well-formed kept, prompt hashed.
    const mixed = JSON.parse(filterSubagentCallArguments(JSON.stringify({
      sessionID: { note: SHAPE_CANARY },
      agent: "coder",
      generation: "2",
      background: true,
      prompt: CANARY_PROMPT,
    }))) as Record<string, unknown>;
    expect(mixed).toEqual({ agent: "coder", background: true, promptHash: sha256(CANARY_PROMPT) });
    // Well-formed values survive byte-identical and re-filtering is a fixed point.
    const wellFormed = { action: "wait", sessionID: "sub-1", generation: 2, timeoutMs: 1000, background: false, promptHash: sha256("p"), agent: "coder" };
    const once = filterSubagentCallArguments(JSON.stringify(wellFormed));
    expect(JSON.parse(once)).toEqual(wellFormed);
    expect(filterSubagentCallArguments(once)).toBe(once);
  });

  test("results: malformed shapes under allowlisted keys are dropped, well-formed survive", async () => {
    const { filterSubagentResultJson } = await import("../src/subagents/persistence");
    const malformed: Record<string, unknown> = {
      isError: SHAPE_CANARY, // not a boolean
      code: { c: SHAPE_CANARY }, // object, not a closed code
      sessionID: { note: SHAPE_CANARY }, // object
      generation: [SHAPE_CANARY], // array
      status: SHAPE_CANARY, // free text, not a closed status
      truncated: "yes", // not a boolean
      queuedFollowUpDropped: { drop: SHAPE_CANARY }, // object
    };
    const filtered = JSON.parse(filterSubagentResultJson(JSON.stringify(malformed))) as Record<string, unknown>;
    expect(filtered).toEqual({});
    for (const key of Object.keys(malformed)) expect(filtered).not.toHaveProperty(key);
    // Free text in closed-union fields, overlong IDs and non-integer generations drop.
    expect(JSON.parse(filterSubagentResultJson(JSON.stringify({ code: SHAPE_CANARY })))).toEqual({});
    expect(JSON.parse(filterSubagentResultJson(JSON.stringify({ status: SHAPE_CANARY })))).toEqual({});
    expect(JSON.parse(filterSubagentResultJson(JSON.stringify({ sessionID: "x".repeat(65) })))).toEqual({});
    expect(JSON.parse(filterSubagentResultJson(JSON.stringify({ generation: "1" })))).toEqual({});
    // Well-formed results survive byte-identical and re-filtering is a fixed point.
    const wellFormed = { isError: false, sessionID: "sub-1", generation: 1, status: "completed", truncated: false, queuedFollowUpDropped: true };
    const once = filterSubagentResultJson(JSON.stringify(wellFormed));
    expect(JSON.parse(once)).toEqual(wellFormed);
    expect(filterSubagentResultJson(once)).toBe(once);
    const failure = { isError: true, code: "child_failed", sessionID: "sub-1", generation: 2, status: "failed", truncated: false };
    expect(JSON.parse(filterSubagentResultJson(JSON.stringify(failure)))).toEqual(failure);
    // The code-only failure envelope is itself a fixed point.
    const safe = filterSubagentResultJson("not-json");
    expect(filterSubagentResultJson(safe)).toBe(safe);
  });

  test("filterSubagentMessages drops malformed subagent fields end-to-end and fails closed on an unclosed envelope", async () => {
    const { filterSubagentMessages } = await import("../src/subagents/persistence");
    const messages: ChatMessage[] = [
      {
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "c1", name: "subagent", arguments: JSON.stringify({ sessionID: { note: SHAPE_CANARY }, agent: [SHAPE_CANARY], background: true, generation: 1, prompt: CANARY_PROMPT }) },
        ],
      },
      { role: "tool", content: JSON.stringify({ isError: false, code: { c: SHAPE_CANARY }, sessionID: "sub-1", generation: 1, status: SHAPE_CANARY, truncated: false, output: SHAPE_CANARY }), toolCallId: "c1" },
      {
        role: "user",
        content: `wake <background-result>${JSON.stringify({ sessionID: [SHAPE_CANARY], generation: 1, status: "completed", truncated: false })}</background-result> tail <background-result>not-json ${SHAPE_CANARY}`,
      },
    ];
    const filtered = filterSubagentMessages(messages);
    const json = JSON.stringify(filtered);
    expect(json).not.toContain(SHAPE_CANARY);
    expect(json).toContain("sub-1");
    expect(json).toContain(sha256(CANARY_PROMPT));
    const call = JSON.parse(filtered[0]!.toolCalls![0]!.arguments) as Record<string, unknown>;
    expect(call).toEqual({ background: true, generation: 1, promptHash: sha256(CANARY_PROMPT) });
    const result = JSON.parse(filtered[1]!.content) as Record<string, unknown>;
    expect(result).toEqual({ isError: false, sessionID: "sub-1", generation: 1, truncated: false });
    // A closed envelope keeps its well-formed fields; an unclosed one fails closed
    // to the stable code-only envelope instead of persisting raw content.
    const wake = filtered[2]!.content;
    const inners = [...wake.matchAll(/<background-result>([\s\S]*?)<\/background-result>/g)].map((m) => JSON.parse(m[1]) as Record<string, unknown>);
    expect(inners[0]).toEqual({ generation: 1, status: "completed", truncated: false });
    expect(inners[1]).toEqual({ isError: true, code: "child_failed", status: "failed", truncated: false });
  });
});

describe("handoffState of a live epoch (#773, spec §5)", () => {
  const runtimeWith = (
    openGeneration: (request: OpenGenerationRequest) => Promise<ChildGeneration>,
    closeTimeoutMs?: number,
  ): { runtime: SubagentRuntime; audit: Auditor } => {
    const audit = new Auditor(join(dir(), "audit.jsonl"));
    const runtime = createSubagentRuntime({
      auditor: audit,
      maxActive: 4,
      spawnLimit: 8,
      ...(closeTimeoutMs === undefined ? {} : { closeTimeoutMs }),
      openGeneration,
    });
    return { runtime, audit };
  };
  const ctx = () => ({ run: "r1", agent: "planner", cwd: dir() });
  const create = { agent: "coder", description: "d", prompt: "p", background: true } as const;

  test("children_active while a background generation is non-settled; clear after settle+delivery", async () => {
    let release!: (turn: ChildTurn) => void;
    const { runtime } = runtimeWith(async () => ({
      run: () => new Promise<ChildTurn>((resolve) => { release = resolve; }),
      close: async () => {},
    }));
    let handle!: ParentSubagentHandle;
    const outcomes: SubagentResult[] = [];
    handle = runtime.openParent({
      parentSessionID: "p1",
      deliver: (outcome) => {
        outcomes.push(outcome);
        const record = handle.inbox.get(outcome.sessionID!, outcome.generation!);
        if (record !== undefined) handle.inbox.delivered(record);
      },
    });
    const running = await handle.execute(create, ctx());
    expect(running).toMatchObject({ status: "running" });
    expect(handle.handoffState?.().childrenActive).toBe(true);
    release({ final: true, messages: [{ role: "assistant", content: "done" }] });
    await flush();
    expect(outcomes).toHaveLength(1);
    expect(handle.handoffState?.().childrenActive).toBe(false);
    await runtime.close();
  });

  test("a paused generation holds children_active (its checkpoint never transfers)", async () => {
    const { runtime } = runtimeWith(async () => ({
      run: async () => ({ final: false, messages: [{ role: "assistant", content: "need approval" }], checkpoint: { step: 1 }, pauseReason: "approval" }),
      close: async () => {},
    }));
    const handle = runtime.openParent({ parentSessionID: "p2", deliver: () => {} });
    await handle.execute(create, ctx());
    await flush();
    expect(handle.handoffState?.().childrenActive).toBe(true);
    await runtime.close();
  });

  test("close_timeout marks the epoch when the close budget expires", async () => {
    const { runtime, audit } = runtimeWith(async () => ({
      run: async () => ({ final: true, messages: [{ role: "assistant", content: "x" }] }),
      close: () => new Promise<void>((resolve) => setTimeout(resolve, 50)),
    }), 1);
    const handle = runtime.openParent({ parentSessionID: "p3", deliver: () => {} });
    await handle.execute(create, ctx());
    await flush();
    await handle.close();
    expect(handle.handoffState?.().closeTimedOut).toBe(true);
    const events = audit.readAll();
    expect(events.some((e) => e.tipo === "subagent.close" && (e.payload as { code?: string }).code === "close_timeout")).toBe(true);
    await runtime.close();
  });
});

// ---------------------------------------------------------------------------
// Task 10 of #680 (#805, spec §3/§5/§7): process composition, registration and
// activation. RED: `AgentSession.close()` is still sync, there is no `submit`
// driver seam, the `subagent` tool is unregistered (runTask throws on the
// explicit allowlist), `DEFAULT_AGENT_TOOLS` lacks it and the per-process
// runtime factory does not exist — the tests below fail until composition.
// ---------------------------------------------------------------------------

describe("Task 10 composition (#805): async close, driver seam, registration guards, process runtime", () => {
  const waitFor = async (check: () => boolean, ms: number): Promise<boolean> => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (check()) return true;
      await Bun.sleep(25);
    }
    return check();
  };

  test("close() is an idempotent Promise: same promise, epoch closed once, run.completed audited once", async () => {
    const runtime = new FakeRuntime();
    const { cwd, session: chat } = makeSession({ subagents: runtime });
    const first = chat.close();
    expect(first).toBeInstanceOf(Promise); // RED: close() is still sync void
    expect(chat.close()).toBe(first); // idempotent: the memoized promise
    await first;
    await chat.close();
    expect(runtime.handles).toHaveLength(1);
    expect(runtime.handles[0]!.closed).toBe(1);
    await expect(chat.send("depois")).rejects.toThrow(/session closed/);
    const events = new Auditor(join(cwd, ".astro", "audit.jsonl")).readAll();
    expect(events.filter((e) => e.tipo === "run.completed")).toHaveLength(1);
  });

  /** Mock provider + real runtime with a gated fake generation, composed session. */
  const setupComposed = (opts: { holdParentSecondCall?: boolean } = {}) => {
    const cwd = dir();
    const configPath = join(cwd, "astro.config.json");
    const seen: string[] = [];
    let releaseChild!: () => void;
    const childGate = new Promise<void>((resolve) => { releaseChild = resolve; });
    let releaseParent!: () => void;
    const parentGate = new Promise<void>((resolve) => { releaseParent = resolve; });
    const usage = { prompt_tokens: 5, completion_tokens: 5 };
    const final = (content: string): Response => Response.json({ choices: [{ message: { content } }], usage });
    const server = Bun.serve({ port: 0, async fetch(req) {
      const body = (await req.json()) as { messages?: Array<{ role: string; content: unknown }> };
      const last = body.messages?.at(-1);
      const content = typeof last?.content === "string" ? last.content : "";
      if (last?.role === "user" && content.includes("<background-result>")) { seen.push("wake"); return final("WAKE-OK"); }
      if (last?.role === "tool") {
        seen.push("final");
        if (opts.holdParentSecondCall === true) { await parentGate; }
        return final("PARENT-FINAL");
      }
      seen.push("create");
      return Response.json({
        choices: [{ message: { content: "", tool_calls: [{ id: "c1", type: "function",
          function: { name: "subagent", arguments: JSON.stringify({ agent: "general", description: "d", prompt: "CHILD-GATE", background: true }) } }] } }],
        usage,
      });
    }});
    writeFileSync(configPath, JSON.stringify({
      providers: { p: { kind: "openai-compat", baseUrl: `http://127.0.0.1:${server.port}/v1`, credentialRef: "KEY" } },
      models: [{ provider: "p", id: "m1", tags: ["writing-code"], context: 8192, price: { inputPerM: 1, outputPerM: 1, fonte: "t", verificado: false } }],
      agent: { model: "p/m1", maxSteps: 4, tools: ["subagent"] },
      permissions: { mode: "bypass" },
      paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
    }));
    const audit = new Auditor(join(cwd, ".astro", "audit.jsonl"));
    const runtime = createSubagentRuntime({
      auditor: audit,
      maxActive: 3,
      spawnLimit: 8,
      openGeneration: async () => ({
        run: async () => { await childGate; return { final: true, messages: [{ role: "assistant", content: "child-done" }] }; },
        close: async () => {},
      }),
    });
    // Capture the epoch handle the session opens so the test can read handoffState.
    let captured: ParentSubagentHandle | undefined;
    const wrapped: SubagentRuntime = {
      openParent: (input) => { captured = runtime.openParent(input); return captured; },
      close: () => runtime.close(),
    };
    const session = new AgentSession({ configPath, cwd, env: testEnv({ KEY: "k" }), systemPrompt: "sys", subagents: wrapped });
    return {
      cwd, session, runtime, server, seen, audit,
      captured: () => captured,
      releaseChild: () => releaseChild(),
      releaseParent: () => releaseParent(),
    };
  };

  test("submit() drives user and synthetic turns through the one parent driver; a settled child wakes a real turn", async () => {
    const env = setupComposed();
    try {
      const chat = env.session as unknown as { submit?: unknown };
      expect(typeof chat.submit).toBe("function"); // RED: no driver seam yet
      const turn = await (env.session as unknown as { submit: (p: string) => Promise<TurnResultLike> }).submit("vai");
      expect(turn.final).toBe("PARENT-FINAL");
      expect(env.seen).toEqual(["create", "final"]);
      // The child is still gated: no wake yet. Release it -> settle -> deliver ->
      // driver pump -> one synthetic wake turn through the same session.
      env.releaseChild();
      expect(await waitFor(() => env.seen.includes("wake"), 10_000)).toBe(true);
      expect(env.seen.filter((s) => s === "wake")).toHaveLength(1);
      // The wake turn must finish before close() (busy guard).
      expect(await waitFor(() => !env.session.isTurnActive(), 10_000)).toBe(true);
      const events = env.audit.readAll();
      expect(events.some((e) => e.tipo === "subagent.wake" && (e.payload as { status?: string }).status === "delivered")).toBe(true);
      expect(JSON.stringify(events)).not.toContain("CHILD-GATE"); // hash-only audit (I-03)
    } finally {
      env.releaseChild();
      await env.session.close();
      await env.runtime.close();
      env.server.stop(true);
    }
  });

  test("aborting a user turn (ESC) never cancels a background child; close() settles the epoch", async () => {
    const env = setupComposed({ holdParentSecondCall: true });
    try {
      const chat = env.session as unknown as { submit: (p: string, signal?: AbortSignal) => Promise<unknown> };
      expect(typeof chat.submit).toBe("function"); // RED: no driver seam yet
      const controller = new AbortController();
      const pending = chat.submit("vai", controller.signal);
      expect(await waitFor(() => env.seen.includes("create"), 10_000)).toBe(true);
      // The background child was admitted and is gated; the parent's 2nd call is held.
      expect(await waitFor(() => env.captured()?.handoffState?.().childrenActive === true, 10_000)).toBe(true);
      controller.abort(); // ESC
      await expect(pending).rejects.toThrow();
      // Background children survive ordinary turn cancellation (spec §5).
      expect(env.captured()?.handoffState?.().childrenActive).toBe(true);
      env.releaseParent();
      env.releaseChild();
      expect(await waitFor(() => env.seen.includes("wake"), 10_000)).toBe(true);
      expect(env.captured()?.handoffState?.().childrenActive).toBe(false);
      expect(await waitFor(() => !env.session.isTurnActive(), 10_000)).toBe(true);
      await env.session.close();
      await env.runtime.close();
    } finally {
      env.releaseParent();
      env.releaseChild();
      if (env.captured() !== undefined) { /* epoch already closed by session.close() */ }
      await env.runtime.close().catch(() => {});
      env.server.stop(true);
    }
  });

  test("runTask registers `subagent` only behind a live handle; defaults include it, explicit agent.tools activates, deny-by-default otherwise (I-01)", async () => {
    const { DEFAULT_AGENT_TOOLS } = await import("../src/core/config");
    expect(DEFAULT_AGENT_TOOLS).toContain("subagent"); // RED: not in the default allowlist yet
    const { runTask } = await import("../src/core/app");
    const { createSubagentTool } = await import("../src/tools/subagent");
    expect(typeof createSubagentTool).toBe("function"); // exists since Task 1; registration is the gap
    const sentTools: string[][] = [];
    const server = Bun.serve({ port: 0, async fetch(req) {
      const body = (await req.json()) as { tools?: Array<{ function?: { name: string } }> };
      sentTools.push((body.tools ?? []).map((t) => t.function?.name ?? "?"));
      return Response.json({ choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
    }});
    const mk = (agentTools: string[] | undefined): { cwd: string; configPath: string } => {
      const cwd = dir();
      const configPath = join(cwd, "astro.config.json");
      writeFileSync(configPath, JSON.stringify({
        providers: { p: { kind: "openai-compat", baseUrl: `http://127.0.0.1:${server.port}/v1`, credentialRef: "KEY" } },
        models: [{ provider: "p", id: "m1", tags: ["writing-code"], context: 8192 }],
        agent: { model: "p/m1", maxSteps: 2, ...(agentTools === undefined ? {} : { tools: agentTools }) },
        paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
      }));
      return { cwd, configPath };
    };
    const handle = {
      execute: async () => ({ isError: true, code: "session_missing", status: "failed", truncated: false, error: "" }),
    } as unknown as ParentSubagentRuntime;
    try {
      // Explicit `agent.tools: ["subagent"]` + live handle activates the tool.
      const a = mk(["subagent"]);
      const ra = await runTask({ configPath: a.configPath, cwd: a.cwd, task: "t", env: testEnv({ KEY: "k" }), subagents: handle });
      expect(ra.final).toBe("ok"); // RED: ConfigError "tool subagent desconhecida"
      expect(sentTools.at(-1)).toContain("subagent");
      // Default allowlist + live handle also sends it.
      const b = mk(undefined);
      await runTask({ configPath: b.configPath, cwd: b.cwd, task: "t", env: testEnv({ KEY: "k" }), subagents: handle });
      expect(sentTools.at(-1)).toContain("subagent");
      // Plain runTask (no handle), default config: no throw, no subagent sent.
      const c = mk(undefined);
      await runTask({ configPath: c.configPath, cwd: c.cwd, task: "t", env: testEnv({ KEY: "k" }) });
      expect(sentTools.at(-1)).not.toContain("subagent");
      expect(sentTools.at(-1)).toContain("read_file");
      // Explicit `agent.tools: ["subagent"]` WITHOUT a handle: deny-by-default, no throw.
      const d = mk(["subagent"]);
      await runTask({ configPath: d.configPath, cwd: d.cwd, task: "t", env: testEnv({ KEY: "k" }) });
      expect(sentTools.at(-1)).not.toContain("subagent");
      expect(sentTools.at(-1)).toEqual([]); // RED: ConfigError instead of the filtered empty allow
    } finally {
      server.stop(true);
    }
  });

  test("one process runtime honors agents.maxActive per project (3) and the global default (2)", async () => {
    const mod = await import("../src/subagents/execution") as unknown as Record<string, unknown>;
    const createSubagentProcessRuntime = mod.createSubagentProcessRuntime as
      | ((opts: { configPath: string; cwd: string; env: Record<string, string> }) => SubagentRuntime | undefined)
      | undefined;
    expect(typeof createSubagentProcessRuntime).toBe("function"); // RED: factory absent
    const factory = createSubagentProcessRuntime as (opts: { configPath: string; cwd: string; env: Record<string, string> }) => SubagentRuntime;
    const mk = (agents?: Record<string, unknown>): { cwd: string; configPath: string } => {
      const cwd = dir();
      const configPath = join(cwd, "astro.config.json");
      writeFileSync(configPath, JSON.stringify({
        providers: { p: { kind: "openai-compat", baseUrl: "http://127.0.0.1:1/v1", credentialRef: "KEY" } },
        models: [{ provider: "p", id: "m1", tags: ["writing-code"], context: 8192 }],
        agent: { model: "p/m1", maxSteps: 2, tools: [] },
        ...(agents === undefined ? {} : { agents }),
        paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
      }));
      return { cwd, configPath };
    };
    const open = (rt: SubagentRuntime, n: number): ParentSubagentHandle[] => {
      const handles: ParentSubagentHandle[] = [];
      for (let i = 0; i < n; i++) handles.push(rt.openParent({ parentSessionID: `p${i}`, deliver: () => {} }));
      return handles;
    };
    // Project tier 3: three open epochs, the fourth is refused at the root cap.
    const three = mk({ maxActive: 3 });
    const rt3 = factory({ configPath: three.configPath, cwd: three.cwd, env: testEnv({ KEY: "k" }) });
    expect(rt3).toBeDefined();
    const h3 = open(rt3!, 3);
    expect(() => rt3!.openParent({ parentSessionID: "p3", deliver: () => {} })).toThrow(/root cap/);
    for (const h of h3) await h.close();
    await rt3!.close();
    // Global default 2: two open epochs, the third is refused.
    const two = mk();
    const rt2 = factory({ configPath: two.configPath, cwd: two.cwd, env: testEnv({ KEY: "k" }) });
    expect(rt2).toBeDefined();
    const h2 = open(rt2!, 2);
    expect(() => rt2!.openParent({ parentSessionID: "p2", deliver: () => {} })).toThrow(/root cap/);
    for (const h of h2) await h.close();
    await rt2!.close();
  });

  test("two sessions on one process runtime count as two root epochs (no globals, one runtime)", async () => {
    const runtime = new FakeRuntime();
    const a = makeSession({ subagents: runtime });
    const b = makeSession({ subagents: runtime });
    try {
      expect(runtime.handles).toHaveLength(2);
      expect(new Set(runtime.handles.map((h) => h.parentSessionID))).toEqual(new Set([a.session.id, b.session.id]));
    } finally {
      await a.session.close();
      await b.session.close();
    }
  });
});

/** Local structural type so the RED assertions read clearly without new imports. */
interface TurnResultLike { final: string }
