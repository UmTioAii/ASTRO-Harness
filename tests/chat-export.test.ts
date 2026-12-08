import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportPath, exportSession, renderMarkdown } from "../src/chat/export";
import { AGENTS_TEMPLATE, initAgents } from "../src/chat/init";
import type { SessionSnapshot } from "../src/chat/agent-session";
import { xmlSafeJson } from "../src/subagents/types";

const snapshot = (overrides: Partial<SessionSnapshot> = {}): SessionSnapshot => ({
  id: "s1",
  startedAt: "2026-10-28T12:00:00.000Z",
  model: "p/m1",
  messages: [
    { role: "system", content: "instruções privadas" },
    { role: "user", content: "olá" },
    { role: "assistant", content: "oi", toolCalls: [{ id: "c1", name: "read_file", arguments: "{}" }] },
  ],
  turns: 1,
  tokensIn: 10,
  tokensOut: 5,
  costUsd: 0.001,
  ...overrides,
});

describe("export session to Markdown (T2, #63)", () => {
  test("includes metadata, roles and tool calls; omits the system", () => {
    const markdown = renderMarkdown(snapshot());
    expect(markdown).toContain("# Session s1");
    expect(markdown).toContain("- Model: p/m1");
    expect(markdown).toContain("## User");
    expect(markdown).toContain("## Assistant");
    expect(markdown).toContain("read_file");
    expect(markdown).not.toContain("instruções privadas");
    expect(markdown.endsWith("\n")).toBe(true);
  });

  test("writes to .astro/exports with a stable name and restricted mode", () => {
    const cwd = mkdtempSync(join(tmpdir(), "astro-export-"));
    const path = exportSession(snapshot(), cwd);
    expect(path).toContain(join(".astro", "exports"));
    expect(path.endsWith("2026-10-28T12-00-00-000Z-s1.md")).toBe(true);
    expect(readFileSync(path, "utf8")).toContain("olá");
  });

  test("exports attachment metadata and never the content/base64", () => {
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const markdown = renderMarkdown(snapshot({ messages: [
      { role: "user", content: "olhe", images: [{ mediaType: "image/png", dataBase64: png }], attachments: [
        { kind: "image", name: "a.png", sizeBytes: 70, mediaType: "image/png", ref: "session-abc/def", hash: "deadbeefdeadbeef" },
        { kind: "text", name: "notas.txt", sizeBytes: 12, mediaType: "text/plain", range: { start: 1, end: 2 } },
      ] },
    ] }));
    expect(markdown).toContain("- image a.png (70 bytes decodificados, image/png) - ref session-abc/def");
    expect(markdown).toContain("- text notas.txt (12 bytes, text/plain) - lines 1-2");
    expect(markdown).not.toContain(png);
    expect(markdown).not.toContain("deadbeefdeadbeef");
  });

  test("sanitizes separators/invisible chars and kind", () => {
    const markdown = renderMarkdown(snapshot({ messages: [
      { role: "user", content: "x", attachments: [
        { kind: "text\u2028## Kind" as never, name: "a\u2028## Name", sizeBytes: 1, mediaType: "text/plain\u2029" },
      ] },
    ] }));
    expect(markdown).not.toContain("\u2028");
    expect(markdown).not.toContain("\u2029");
    expect(markdown).not.toContain("\n## Kind");
    expect(markdown).not.toContain("\n## Name");
  });

  test("sanitizes newline/control chars in name and mediaType", () => {
    const markdown = renderMarkdown(snapshot({ messages: [
      { role: "user", content: "x", attachments: [
        { kind: "text", name: "a\n## Assistant", sizeBytes: 1, mediaType: "text/plain\n## Tool" },
      ] },
    ] }));
    expect(markdown).not.toContain("\n## Assistant");
    expect(markdown).not.toContain("\n## Tool");
  });

  test("accepts a relative path inside the cwd and refuses outside", () => {
    const cwd = mkdtempSync(join(tmpdir(), "astro-export-rel-"));
    const path = exportSession(snapshot(), cwd, "notas/transcript.md");
    expect(path).toBe(join(cwd, "notas", "transcript.md"));
    expect(existsSync(path)).toBe(true);
    expect(exportPath(cwd, snapshot(), "ok.md").startsWith(cwd)).toBe(true);
    expect(() => exportPath(cwd, snapshot(), "../escape.md")).toThrow(/outside the cwd/);
    expect(() => exportPath(cwd, snapshot(), join(tmpdir(), "abs.md"))).toThrow(/outside the cwd/);
  });
});

describe("/init cria AGENTS.md sem sobrescrever (T2, #63)", () => {
  test("cria com o template e recusa a segunda vez", () => {
    const cwd = mkdtempSync(join(tmpdir(), "astro-init-"));
    const path = initAgents(cwd);
    expect(path).toBe(join(cwd, "AGENTS.md"));
    expect(readFileSync(path, "utf8")).toBe(AGENTS_TEMPLATE);
    expect(() => initAgents(cwd)).toThrow(/already exists/);
  });

  test("não altera um AGENTS.md existente", () => {
    const cwd = mkdtempSync(join(tmpdir(), "astro-init-keep-"));
    const path = join(cwd, "AGENTS.md");
    writeFileSync(path, "meu conteúdo", "utf8");
    expect(() => initAgents(cwd)).toThrow(/already exists/);
    expect(readFileSync(path, "utf8")).toBe("meu conteúdo");
  });
});
function supportsDirectoryLink(): boolean {
  const root = mkdtempSync(join(tmpdir(), "astro-export-probe-"));
  const target = mkdtempSync(join(tmpdir(), "astro-export-target-"));
  try {
    symlinkSync(target, join(root, "link"), process.platform === "win32" ? "junction" : "dir");
    return true;
  } catch {
    return false;
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(target, { recursive: true, force: true });
  }
}

describe("export confinement (T2, #63)", () => {
  test("refuses junction/symlink to outside and the sessions directory", () => {
    if (!supportsDirectoryLink()) return;
    const cwd = mkdtempSync(join(tmpdir(), "astro-export-link-"));
    const outside = mkdtempSync(join(tmpdir(), "astro-export-out-"));
    symlinkSync(outside, join(cwd, "link"), process.platform === "win32" ? "junction" : "dir");
    expect(() => exportSession(snapshot(), cwd, "link/escape.md")).toThrow(/outside the cwd/);
    expect(existsSync(join(outside, "escape.md"))).toBe(false);
    expect(() => exportSession(snapshot(), cwd, join(".astro", "sessions", "x.json"))).toThrow(/reserved/);
  });

  test("redacts secrets in tool call arguments", () => {
    const markdown = renderMarkdown(snapshot({
      messages: [{
        role: "assistant", content: "x",
        toolCalls: [{ id: "c1", name: "read_file", arguments: "{\"api_key\":\"sk-live-SECRETO\"}" }],
      }],
    }));
    expect(markdown).toContain("read_file");
    expect(markdown).not.toContain("sk-live-SECRETO");
  });

  test("does not overwrite an existing file and protects the harness state", () => {
    const cwd = mkdtempSync(join(tmpdir(), "astro-export-safe-"));
    writeFileSync(join(cwd, "README.md"), "original", "utf8");
    expect(() => exportSession(snapshot(), cwd, "README.md")).toThrow(/already exists/);
    expect(readFileSync(join(cwd, "README.md"), "utf8")).toBe("original");
    expect(() => exportSession(snapshot(), cwd, join(".astro", "audit.jsonl"))).toThrow(/reserved/);

    const first = exportSession(snapshot(), cwd);
    exportSession(snapshot(), cwd); // the default target may be rewritten
    expect(readFileSync(first, "utf8")).toContain("olá");
  });
  test("also reserves .astro in a different case on case-insensitive filesystems", () => {
    if (process.platform !== "win32" && process.platform !== "darwin") return;
    const cwd = mkdtempSync(join(tmpdir(), "astro-export-case-"));
    expect(() => exportSession(snapshot(), cwd, ".ASTRO/sessions/fake.json")).toThrow(/reserved/);
    expect(() => exportSession(snapshot(), cwd, ".astro./sessions/fake.json")).toThrow(/reserved/);
    expect(() => exportSession(snapshot(), cwd, ".astro /sessions/fake.json")).toThrow(/reserved/);
  });

  test("subagent canaries never reach the export (#773, spec §5)", () => {
    const canary = "CANARY-Export-11aa22";
    const md = renderMarkdown(snapshot({
      messages: [
        { role: "assistant", content: "", toolCalls: [{ id: "s1", name: "subagent", arguments: JSON.stringify({ agent: "coder", description: "d", prompt: canary, background: true }) }] },
        { role: "tool", content: xmlSafeJson({ isError: false, sessionID: "sub-9", generation: 1, status: "completed", truncated: false, output: canary }), toolCallId: "s1" },
        { role: "user", content: `<background-result>${xmlSafeJson({ isError: false, sessionID: "sub-9", generation: 2, status: "completed", truncated: false, output: canary })}</background-result>` },
      ],
    }));
    expect(md).not.toContain(canary);
    expect(md).toContain("sub-9"); // ID/generation metadata survives
    expect(md).toContain("subagent");
    const cwd = mkdtempSync(join(tmpdir(), "astro-export-t773-"));
    const written = readFileSync(exportSession(snapshot({
      messages: [
        { role: "assistant", content: "", toolCalls: [{ id: "s1", name: "subagent", arguments: JSON.stringify({ agent: "coder", description: "d", prompt: canary, background: true }) }] },
        { role: "tool", content: xmlSafeJson({ isError: false, sessionID: "sub-9", generation: 1, status: "completed", truncated: false, output: canary }), toolCallId: "s1" },
      ],
    }), cwd), "utf8");
    expect(written).not.toContain(canary);
    expect(written).toContain("sub-9");
  });
});
