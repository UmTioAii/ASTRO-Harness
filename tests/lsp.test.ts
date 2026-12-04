import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lspTool, closeLspSessions } from "../src/tools/lsp";

afterEach(async () => {
  await closeLspSessions();
});

const UTILS = `export function add(a: number, b: number): number {
  return a + b;
}
`;
const MAIN = `import { add } from "./utils";
export function main(): number {
  return add(1, 2);
}
`;

function setupWorkspace(): string {
  const cwd = mkdtempSync(join(tmpdir(), "astro-lsp-"));
  writeFileSync(join(cwd, "utils.ts"), UTILS);
  writeFileSync(join(cwd, "main.ts"), MAIN);
  return cwd;
}

const ctx = (cwd: string) => ({ cwd, run: "r1", agent: "coder" });

interface Location {
  file: string;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
}

describe("lsp tool (F4-4)", () => {
  test("correct manifest", () => {
    expect(lspTool.manifest.name).toBe("lsp");
    expect(lspTool.manifest.risk).toBe("low");
    expect(lspTool.manifest.permission).toBe("read");
    expect(lspTool.manifest.timeoutMs).toBe(15_000);
    expect(lspTool.manifest.retryable).toBe(true);
    const params = lspTool.manifest.parameters as { properties: Record<string, unknown>; required: string[] };
    expect(params.properties).toHaveProperty("command");
    expect(params.properties).toHaveProperty("file");
    expect(params.properties).toHaveProperty("line");
    expect(params.properties).toHaveProperty("column");
    expect((params.properties.line as { description?: string }).description).toBe("Line (1-based).");
    expect((params.properties.column as { description?: string }).description).toBe("Column (1-based).");
    expect(params.required).toContain("command");
    expect(params.required).toContain("file");
    expect(params.required).toContain("line");
    expect(params.required).toContain("column");
  });

  test("definition: navigates to the definition of a function in another file", async () => {
    const cwd = setupWorkspace();
    // `add` used in the import of main.ts: line 1, column 10
    const result = await lspTool.execute(
      { command: "definition", file: "main.ts", line: 1, column: 10 },
      ctx(cwd),
    );
    expect(result.isError).toBeFalsy();
    const locations = JSON.parse(result.output) as Location[];
    expect(locations.length).toBeGreaterThanOrEqual(1);
    const target = locations.find((l) => l.file.endsWith("utils.ts"));
    expect(target).toBeDefined();
    expect(target!.file).toContain(cwd);
  });

  test("definition: usage inside the code body also resolves", async () => {
    const cwd = setupWorkspace();
    // `add(` on line 3, column 10
    const result = await lspTool.execute(
      { command: "definition", file: "main.ts", line: 3, column: 10 },
      ctx(cwd),
    );
    expect(result.isError).toBeFalsy();
    const locations = JSON.parse(result.output) as Location[];
    expect(locations.some((l) => l.file.endsWith("utils.ts"))).toBe(true);
  });

  test("references: finds the references of the declared function", async () => {
    const cwd = setupWorkspace();
    // declaration of `add` in utils.ts: line 1, column 17
    const result = await lspTool.execute(
      { command: "references", file: "utils.ts", line: 1, column: 17 },
      ctx(cwd),
    );
    expect(result.isError).toBeFalsy();
    const locations = JSON.parse(result.output) as Location[];
    // includes the declaration (utils.ts) and the usages (main.ts)
    expect(locations.some((l) => l.file.endsWith("utils.ts"))).toBe(true);
    expect(locations.some((l) => l.file.endsWith("main.ts"))).toBe(true);
  });

  test("hover: returns type information", async () => {
    const cwd = setupWorkspace();
    const result = await lspTool.execute(
      { command: "hover", file: "utils.ts", line: 1, column: 17 },
      ctx(cwd),
    );
    expect(result.isError).toBeFalsy();
    expect(result.output).toContain("add");
    expect(result.output.toLowerCase()).toContain("function");
  });

  test("hover redacts the secret in the doc/type before returning (I-03)", async () => {
    const secret = ["s", "k", "-", "proj", "lspHover987654321"].join("");
    const cwd = mkdtempSync(join(tmpdir(), "astro-lsp-redact-"));
    writeFileSync(join(cwd, "utils.ts"), `/** token ${secret} */\nexport function add(a: number, b: number): number {\n  return a + b;\n}\n`);
    const result = await lspTool.execute(
      { command: "hover", file: "utils.ts", line: 2, column: 17 },
      ctx(cwd),
    );
    expect(result.isError).toBeFalsy();
    expect(result.output).not.toContain(secret);
    expect(result.output).toContain("[REDACTED]");
  });

  test("hover on an empty position → clear empty result", async () => {
    const cwd = setupWorkspace();
    // line 2, column 3: `return a + b;` — hover over whitespace/keyword
    const result = await lspTool.execute(
      { command: "hover", file: "utils.ts", line: 2, column: 1 },
      ctx(cwd),
    );
    // may have hover (keyword) or not; it must not be an error
    expect(result.isError).toBeFalsy();
  });

  test("invalid command → clear error", async () => {
    const cwd = setupWorkspace();
    const result = await lspTool.execute(
      { command: "rename", file: "utils.ts", line: 1, column: 17 } as never,
      ctx(cwd),
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain("command");
  });

  test("missing file → clear error", async () => {
    const cwd = setupWorkspace();
    const result = await lspTool.execute(
      { command: "definition", file: "ghost.ts", line: 1, column: 1 },
      ctx(cwd),
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain("does not exist");
  });

  test("a path outside the cwd is an error (I-11)", async () => {
    const cwd = setupWorkspace();
    const result = await lspTool.execute(
      { command: "definition", file: "../utils.ts", line: 1, column: 1 },
      ctx(cwd),
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain("outside");
  });
});
