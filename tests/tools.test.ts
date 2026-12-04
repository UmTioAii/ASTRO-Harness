import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Auditor } from "../src/audit";
import { CallJournal } from "../src/call-id";
import { ToolExecutor } from "../src/tools/executor";
import { resolveWithin } from "../src/tools/paths";
import { globTool } from "../src/tools/glob";
import { readFileTool } from "../src/tools/read-file";
import type { Tool, ToolManifest, ToolResult } from "../src/tools/types";
import { writeFileTool } from "../src/tools/write-file";
import { dockerSandboxModule, type DockerMock, type RunCommandModule } from "./helpers/docker-mock";

const dir = () => mkdtempSync(join(tmpdir(), "astro-tools-"));
const ctx = (cwd: string) => ({ cwd, run: "r1", agent: "default" });
let mod: RunCommandModule;
let mock: DockerMock;
const mkExec = (cwd: string) => {
  const tools = [readFileTool, writeFileTool, mod.runCommandTool];
  return new ToolExecutor({ approveTool: () => true, tools, allow: tools.map((t) => t.manifest.name), audit: new Auditor(join(cwd, ".astro", "audit.jsonl")) });
};

beforeEach(async () => { ({ mod, mock } = await dockerSandboxModule("tools")); }); // shell só no sandbox (slice 4b)
afterEach(() => mock.restore());

test("a path outside the cwd is refused; inside is accepted", () => {
  const cwd = dir();
  expect(resolveWithin(cwd, "ok.txt")).toBe(join(cwd, "ok.txt"));
  expect(() => resolveWithin(cwd, "../escape.txt")).toThrow(/outside/);
  expect(() => resolveWithin(cwd, resolve(cwd, "..", "outside.txt"))).toThrow(/outside/);
});

test("write+read roundtrip no cwd", async () => {
  const cwd = dir();
  const ex = mkExec(cwd);
  const w = await ex.run(ctx(cwd), { id: "1", name: "write_file", arguments: JSON.stringify({ path: "a.txt", content: "olá" }) });
  expect(w.isError).toBeFalsy();
  const r = await ex.run(ctx(cwd), { id: "2", name: "read_file", arguments: JSON.stringify({ path: "a.txt" }) });
  expect(r.output).toBe("lines 1-1 of 1\nolá");
  expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("olá");
});

test("tool desconhecida, args ilegíveis e fora do allow → erro, não crash", async () => {
  const cwd = dir();
  const ex = mkExec(cwd);
  expect((await ex.run(ctx(cwd), { id: "1", name: "ghost", arguments: "{}" })).isError).toBe(true);
  expect((await ex.run(ctx(cwd), { id: "2", name: "read_file", arguments: "{quebrado" })).isError).toBe(true);
  const denied = new ToolExecutor({ approveTool: () => true, tools: [readFileTool], allow: [], audit: new Auditor(join(cwd, ".astro", "audit2.jsonl")) });
  expect((await denied.run(ctx(cwd), { id: "3", name: "read_file", arguments: '{"path":"a.txt"}' })).isError).toBe(true);
});

test("timeout devolve erro", async () => {
  const cwd = dir();
  const slow: Tool = {
    manifest: { name: "slow", description: "x", parameters: {}, risk: "low", permission: "read", timeoutMs: 30, retryable: false, idempotent: true, sideEffects: "none", class: "read_common" },
    execute: () => new Promise<ToolResult>(() => {}),
  };
  const ex = new ToolExecutor({ approveTool: () => true, tools: [slow], allow: ["slow"], audit: new Auditor(join(cwd, ".astro", "audit.jsonl")) });
  const r = await ex.run(ctx(cwd), { id: "1", name: "slow", arguments: "{}" });
  expect(r.isError).toBe(true);
  expect(r.output.toLowerCase()).toContain("timeout");
});

test("timeoutMs 0 desliga o timeout: a tool interativa espera a resposta humana", async () => {
  const cwd = dir();
  let release: (() => void) | undefined;
  const interactive: Tool = {
    manifest: { name: "interactive", description: "x", parameters: {}, risk: "low", permission: "read", timeoutMs: 0, retryable: false, idempotent: true, sideEffects: "none", class: "read_common" },
    execute: () => new Promise<ToolResult>((resolve) => { release = () => resolve({ output: "answered" }); }),
  };
  const ex = new ToolExecutor({ approveTool: () => true, tools: [interactive], allow: ["interactive"], audit: new Auditor(join(cwd, ".astro", "audit.jsonl")) });
  const run = ex.run(ctx(cwd), { id: "1", name: "interactive", arguments: "{}" });
  // Well past the 30 ms bound the previous test uses: only an explicit `0` keeps it alive.
  await new Promise((resolve) => setTimeout(resolve, 60));
  release?.();
  const r = await run;
  expect(r.isError).not.toBe(true);
  expect(r.output).toBe("answered");
});

test("emite tool.start antes da execução e tool.end com a duração (#600)", async () => {
  const cwd = dir();
  const events: Array<{ phase: string; callId: string; isError?: boolean; durationMs?: number }> = [];
  let during: typeof events = [];
  const probe: Tool = {
    manifest: { name: "probe", description: "x", parameters: {}, risk: "low", permission: "read", timeoutMs: 1000, retryable: false, idempotent: false, sideEffects: "none", class: "read_common" },
    execute: async () => { during = [...events]; return { output: "ok" }; },
  };
  const ex = new ToolExecutor({ approveTool: () => true, tools: [probe], allow: ["probe"], audit: new Auditor(join(cwd, ".astro", "audit.jsonl")) });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  try {
    await ex.run({ ...ctx(cwd), onToolEvent: async (event) => { events.push(event); throw new Error("consumer bug"); } },
      { id: "c1", name: "probe", arguments: "{}" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  expect(during.map((event) => event.phase)).toEqual(["start"]);
  expect(events.map((event) => event.phase)).toEqual(["start", "end"]);
  expect(events[0]).toMatchObject({ callId: "c1", name: "probe" });
  expect(events[1]).toMatchObject({ callId: "c1", isError: false });
  expect(typeof events[1]!.durationMs).toBe("number");
});

test("run_command captura a saída", async () => {
  const cwd = dir();
  const ex = mkExec(cwd);
  const r = await ex.run(ctx(cwd), { id: "1", name: "run_command", arguments: JSON.stringify({ command: "bun --version" }) });
  expect(r.isError).toBeFalsy();
  expect(r.output.length).toBeGreaterThan(0);
});

// Segredo sintético construído em runtime (gate G6: sem literal de segredo no diff).
const RUN_SECRET = ["s", "k", "-"].join("") + "slice3a-run-synthetic-9f8e7d6c5b";

test("run_command redige stdout antes de truncar (ADR-0027, I-03)", async () => {
  const cwd = dir();
  writeFileSync(
    join(cwd, "p.js"),
    `console.log("token=" + ${JSON.stringify(RUN_SECRET)});\n` +
      `console.log("y".repeat(20_000));\n` +
      `console.log(${JSON.stringify(RUN_SECRET)});\n`,
  );
  const r = await mod.runCommandTool.execute({ command: "bun p.js" }, ctx(cwd));
  expect(r.isError).toBeFalsy();
  // O segredo cru não pode aparecer em lugar nenhum da saída truncada…
  expect(r.output).not.toContain(RUN_SECRET);
  // …e o que cabe nos primeiros 10k chars sai mascarado, não verbatim.
  expect(r.output).toContain("[REDACTED]");
  expect(r.output.length).toBeLessThanOrEqual(10_000);
});

test("emite tool.call e tool.result na auditoria", async () => {
  const cwd = dir();
  const ex = mkExec(cwd);
  await ex.run(ctx(cwd), { id: "1", name: "write_file", arguments: JSON.stringify({ path: "b.txt", content: "x" }) });
  const lines = readFileSync(join(cwd, ".astro", "audit.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  expect(lines.map((l) => l.tipo)).toEqual(["tool.call", "permission.decision", "tool.result"]);
});

test("tool.result carrega durationMs inteiro e não negativo", async () => {
  const cwd = dir();
  const ex = mkExec(cwd);
  await ex.run(ctx(cwd), { id: "1", name: "write_file", arguments: JSON.stringify({ path: "t.txt", content: "x" }) });
  const lines = readFileSync(join(cwd, ".astro", "audit.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const result = lines.find((line) => line.tipo === "tool.result");
  expect(result.payload).toMatchObject({ name: "write_file", isError: false });
  expect(Number.isInteger(result.payload.durationMs)).toBe(true);
  expect(result.payload.durationMs).toBeGreaterThanOrEqual(0);
});

test("tool.result do journal (dedup) também carrega durationMs", async () => {
  const cwd = dir();
  const ex = mkExec(cwd);
  const journal = new CallJournal();
  const journalCtx = { ...ctx(cwd), step: 1, journal };
  const call = { id: "1", name: "write_file", arguments: JSON.stringify({ path: "j.txt", content: "x" }) };
  await ex.run(journalCtx, call);
  await ex.run(journalCtx, call); // dedup: devolve o cache sem novo tool.result
  const lines = readFileSync(join(cwd, ".astro", "audit.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const results = lines.filter((line) => line.tipo === "tool.result");
  expect(results).toHaveLength(1);
  expect(Number.isInteger(results[0].payload.durationMs)).toBe(true);
  expect(lines.some((line) => line.tipo === "tool.dedup")).toBe(true);
});

// S6 (#603): the executor classifies every failure with the closed taxonomy.
/** Minimal tool with the required manifest fields. */
const toolOf = (name: string, execute: Tool["execute"], overrides: Partial<ToolManifest> = {}): Tool => ({
  manifest: { name, description: "x", parameters: {}, risk: "low", permission: "read", timeoutMs: 1000, retryable: false, idempotent: true, sideEffects: "none", class: "read_common", ...overrides },
  execute,
});

test("taxonomy: unknown tool and allowlist denial are denied, bad arguments are invalid", async () => {
  const cwd = dir();
  const ex = mkExec(cwd);
  expect((await ex.run(ctx(cwd), { id: "1", name: "ghost", arguments: "{}" })).failure).toBe("denied");
  expect((await ex.run(ctx(cwd), { id: "2", name: "read_file", arguments: "{quebrado" })).failure).toBe("invalid");
  const denied = new ToolExecutor({ approveTool: () => true, tools: [readFileTool], allow: [], audit: new Auditor(join(cwd, ".astro", "a3.jsonl")) });
  expect((await denied.run(ctx(cwd), { id: "3", name: "read_file", arguments: '{"path":"a.txt"}' })).failure).toBe("denied");
});

test("taxonomy: a confinement refusal is denied by cause, not by error class", async () => {
  const cwd = dir();
  const glob = await globTool.execute({ pattern: "../outside/**" }, ctx(cwd));
  expect(glob.isError).toBe(true);
  expect(glob.failure).toBe("denied");
  const read = await readFileTool.execute({ path: "../x" }, ctx(cwd));
  expect(read.isError).toBe(true);
  expect(read.failure).toBe("denied");
});

test("taxonomy: permission, ceiling and invalid manifest denials keep the policy code", async () => {
  const cwd = dir();
  const writer = toolOf("writer", async () => ({ output: "ok" }), { class: "edit", permission: "write", sideEffects: "filesystem" });
  const weak = new ToolExecutor({ permission: "read-only", approveTool: () => true, tools: [writer], allow: ["writer"], audit: new Auditor(join(cwd, ".astro", "p1.jsonl")) });
  expect((await weak.run(ctx(cwd), { id: "1", name: "writer", arguments: "{}" })).failure).toBe("denied");

  const capped = new ToolExecutor({ approveTool: () => true, tools: [readFileTool], allow: ["read_file"], ceiling: ["ghost"], audit: new Auditor(join(cwd, ".astro", "p2.jsonl")) });
  expect((await capped.run(ctx(cwd), { id: "2", name: "read_file", arguments: '{"path":"a.txt"}' })).failure).toBe("denied");

  const broken = toolOf("broken", async () => ({ output: "ok" }), { class: "root" as never });
  const invalid = new ToolExecutor({ approveTool: () => true, tools: [broken], allow: ["broken"], audit: new Auditor(join(cwd, ".astro", "p3.jsonl")) });
  const result = await invalid.run(ctx(cwd), { id: "3", name: "broken", arguments: "{}" });
  expect(result.failure).toBe("denied");
  expect(result.code).toBe("invalid_manifest");
});

test("taxonomy: a tool timeout is timeout", async () => {
  const cwd = dir();
  const slow = toolOf("slow", () => new Promise<ToolResult>(() => {}), { timeoutMs: 30 });
  const ex = new ToolExecutor({ approveTool: () => true, tools: [slow], allow: ["slow"], audit: new Auditor(join(cwd, ".astro", "a4.jsonl")) });
  expect((await ex.run(ctx(cwd), { id: "1", name: "slow", arguments: "{}" })).failure).toBe("timeout");
});

test("taxonomy: expired approval is timeout and cancellation is failed", async () => {
  const cwd = dir();
  const writer = toolOf("writer", async () => ({ output: "ok" }), { class: "edit", permission: "write", sideEffects: "filesystem" });
  const waiting = new ToolExecutor({ approveTool: () => new Promise(() => {}), approvalTimeoutMs: 10, tools: [writer], allow: ["writer"], audit: new Auditor(join(cwd, ".astro", "t1.jsonl")) });
  expect((await waiting.run(ctx(cwd), { id: "1", name: "writer", arguments: "{}" })).failure).toBe("timeout");

  const controller = new AbortController();
  controller.abort();
  const stalled = toolOf("stalled", () => new Promise<ToolResult>(() => {}));
  const ex = new ToolExecutor({ approveTool: () => true, tools: [stalled], allow: ["stalled"], audit: new Auditor(join(cwd, ".astro", "t2.jsonl")) });
  expect((await ex.run({ ...ctx(cwd), signal: controller.signal }, { id: "2", name: "stalled", arguments: "{}" })).failure).toBe("failed");
});

test("taxonomy: a throw, an unclassified result and an unknown code are failed", async () => {
  const cwd = dir();
  const boom = toolOf("boom", () => { throw new Error("boom"); });
  const plain = toolOf("plain", async () => ({ output: "no", isError: true }));
  const bogus = toolOf("bogus", async () => ({ output: "no", isError: true, failure: "bogus" }) as unknown as ToolResult);
  const ex = new ToolExecutor({ approveTool: () => true, tools: [boom, plain, bogus], allow: ["boom", "plain", "bogus"], audit: new Auditor(join(cwd, ".astro", "a5.jsonl")) });
  for (const name of ["boom", "plain", "bogus"]) {
    expect((await ex.run(ctx(cwd), { id: name, name, arguments: "{}" })).failure).toBe("failed");
  }
});

test("taxonomy: write_file denial keeps the path out, a write error is failed", async () => {
  const cwd = dir();
  // Reserved harness state and an escape are policy denials, not failures.
  for (const path of [".astro/audit.jsonl", "../escape.txt"]) {
    const r = await writeFileTool.execute({ path, content: "x" }, ctx(cwd));
    expect(r.isError).toBe(true);
    expect(r.failure).toBe("denied");
    expect(r.output).not.toContain("escape.txt");
    expect(r.output).not.toContain(cwd);
  }
  expect((await writeFileTool.execute({ path: 1, content: "x" }, ctx(cwd))).failure).toBe("invalid");
  writeFileSync(join(cwd, "blocker"), "x");
  expect((await writeFileTool.execute({ path: "blocker/child.txt", content: "x" }, ctx(cwd))).failure).toBe("failed");
});
