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
import { xmlSafeJson, type SubagentResult } from "../src/subagents/types";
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
        content: `wake <background-result>${JSON.stringify({ sessionID: [SHAPE_CANARY], generation: 1, status: "completed", truncated: false })}</background-result> tail <background-result>${JSON.stringify({ sessionID: SHAPE_CANARY })}`,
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
