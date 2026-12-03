import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Auditor } from "../src/audit";
import { PATH_HARD_BLOCKED, type PermissionMode } from "../src/permissions";
import { deletePathTool } from "../src/tools/delete-path";
import { ToolExecutor } from "../src/tools/executor";

const dir = () => mkdtempSync(join(tmpdir(), "astro-delete-"));
const ctx = (cwd: string) => ({ cwd, run: "r1", agent: "a" });

function escapeLink(cwd: string): string | null {
  const outside = dir();
  writeFileSync(join(outside, "x.txt"), "fora");
  try {
    symlinkSync(outside, join(cwd, "link"), process.platform === "win32" ? "junction" : "dir");
    return outside;
  } catch {
    return null;
  }
}

describe("delete_path (#535)", () => {
  test("manifest: delete class, filesystem and path/recursive parameters", () => {
    expect(deletePathTool.manifest.name).toBe("delete_path");
    // `delete` (not `edit`): the MATRIX keeps `ask` in allow-edits and only releases in bypass.
    expect(deletePathTool.manifest.class).toBe("delete");
    expect(deletePathTool.manifest.sideEffects).toBe("filesystem");
    const params = deletePathTool.manifest.parameters as {
      properties: Record<string, unknown>;
      required: string[];
    };
    expect(params.properties).toHaveProperty("path");
    expect(params.properties).toHaveProperty("recursive");
    expect(params.required).toEqual(["path"]);
  });

  test("removes a file and returns the relative path", async () => {
    const cwd = dir();
    writeFileSync(join(cwd, "a.txt"), "x");
    const result = await deletePathTool.execute({ path: "a.txt" }, ctx(cwd));
    expect(result.isError).toBeFalsy();
    expect(result.output).toContain("a.txt");
    expect(existsSync(join(cwd, "a.txt"))).toBe(false);
  });

  test("a directory without recursive is refused and the tree stays intact", async () => {
    const cwd = dir();
    mkdirSync(join(cwd, "tree", "nested"), { recursive: true });
    writeFileSync(join(cwd, "tree", "nested", "a.txt"), "x");
    const result = await deletePathTool.execute({ path: "tree" }, ctx(cwd));
    expect(result.isError).toBe(true);
    expect(result.output).toContain("recursive: true");
    expect(existsSync(join(cwd, "tree", "nested", "a.txt"))).toBe(true);
  });

  test("a directory with recursive: true is removed entirely", async () => {
    const cwd = dir();
    mkdirSync(join(cwd, "tree", "nested"), { recursive: true });
    writeFileSync(join(cwd, "tree", "nested", "a.txt"), "x");
    const result = await deletePathTool.execute({ path: "tree", recursive: true }, ctx(cwd));
    expect(result.isError).toBeFalsy();
    expect(existsSync(join(cwd, "tree"))).toBe(false);
  });

  test("refuses ., the cwd, .. and an absolute path", async () => {
    const cwd = dir();
    writeFileSync(join(cwd, "a.txt"), "x");
    for (const path of [".", "./", "../fora.txt", resolve(cwd), join(cwd, "a.txt")]) {
      const result = await deletePathTool.execute({ path }, ctx(cwd));
      expect(result.isError).toBe(true);
      expect(result.output).toMatch(/working directory|absolute/);
    }
    expect(existsSync(join(cwd, "a.txt"))).toBe(true);
  });

  test("a symlink escaping the cwd is refused (I-11)", async () => {
    const cwd = dir();
    const outside = escapeLink(cwd);
    if (outside === null) return;
    const result = await deletePathTool.execute({ path: "link" }, ctx(cwd));
    expect(result.isError).toBe(true);
    expect(result.output).toContain("outside the working directory");
    expect(existsSync(join(outside, "x.txt"))).toBe(true);
  });

  test(".astro/ and protectedPaths stay reserved", async () => {
    const cwd = dir();
    mkdirSync(join(cwd, ".astro"));
    writeFileSync(join(cwd, ".astro", "audit.jsonl"), "{}");
    writeFileSync(join(cwd, "keep.json"), "{}");
    const state = await deletePathTool.execute({ path: ".astro/audit.jsonl" }, ctx(cwd));
    expect(state.isError).toBe(true);
    expect(state.output).toContain("reserved");
    expect(existsSync(join(cwd, ".astro", "audit.jsonl"))).toBe(true);

    const protectedPath = await deletePathTool.execute(
      { path: "keep.json" },
      { ...ctx(cwd), protectedPaths: [join(cwd, "keep.json")] },
    );
    expect(protectedPath.isError).toBe(true);
    expect(protectedPath.output).toContain("reserved");
    expect(existsSync(join(cwd, "keep.json"))).toBe(true);
  });

  test("recursive is refused when the tree contains a hard-block/protected", async () => {
    const cwd = dir();
    mkdirSync(join(cwd, "project", "src"), { recursive: true });
    writeFileSync(join(cwd, "project", "src", "a.txt"), "x");
    writeFileSync(join(cwd, "project", ".env"), "CHAVE=sintetica\n");
    const result = await deletePathTool.execute({ path: "project", recursive: true }, ctx(cwd));
    expect(result.isError).toBe(true);
    expect(result.output).toContain("hard-block");
    expect(existsSync(join(cwd, "project", ".env"))).toBe(true);
    expect(existsSync(join(cwd, "project", "src", "a.txt"))).toBe(true);
  });

  test("the hard-block beats the MATRIX at dispatch, even in bypass (ADR-0027)", async () => {
    const cwd = dir();
    writeFileSync(join(cwd, ".env"), "CHAVE=sintetica\n");
    const executor = new ToolExecutor({
      tools: [deletePathTool],
      allow: ["delete_path"],
      audit: new Auditor(join(cwd, "audit.jsonl")),
      permissionMode: "bypass",
    });
    const result = await executor.run(ctx(cwd), {
      id: "c1",
      name: "delete_path",
      arguments: JSON.stringify({ path: ".env" }),
    });
    expect(result.isError).toBe(true);
    expect(result.code).toBe(PATH_HARD_BLOCKED);
    expect(existsSync(join(cwd, ".env"))).toBe(true);
  });

  test("approval matrix: ask asks, allow-edits keeps asking, bypass does not", async () => {
    const run = async (mode: PermissionMode) => {
      const cwd = dir();
      writeFileSync(join(cwd, "a.txt"), "x");
      let asked = 0;
      const executor = new ToolExecutor({
        tools: [deletePathTool],
        allow: ["delete_path"],
        audit: new Auditor(join(cwd, "audit.jsonl")),
        permissionMode: mode,
        approveTool: () => {
          asked++;
          return true;
        },
      });
      const result = await executor.run(ctx(cwd), {
        id: "c1",
        name: "delete_path",
        arguments: JSON.stringify({ path: "a.txt" }),
      });
      return { asked, result, deleted: !existsSync(join(cwd, "a.txt")) };
    };
    expect(await run("ask")).toMatchObject({ asked: 1, deleted: true });
    expect(await run("allow-edits")).toMatchObject({ asked: 1, deleted: true });
    expect(await run("bypass")).toMatchObject({ asked: 0, deleted: true });
  });

  test("NTFS ADS (.env::$DATA) does not pierce the hard-block on a direct call (review)", async () => {
    if (process.platform !== "win32") return; // the ADS form only exists on NTFS
    const cwd = dir();
    writeFileSync(join(cwd, ".env"), "CHAVE=sintetica\n");
    const result = await deletePathTool.execute({ path: ".env::$DATA" }, ctx(cwd));
    expect(result.isError).toBe(true);
    expect(result.output).toContain("hard-block");
    expect(existsSync(join(cwd, ".env"))).toBe(true);
  });

  test("allow-critical does not authorize the delete (decision: only point read/write)", async () => {
    const cwd = dir();
    // *Configurable* critical name: the gate's allow-critical releases it, the tool does not obey.
    const critical = join(cwd, "db-password.txt");
    writeFileSync(critical, "valor-sintetico\n");
    const executor = new ToolExecutor({
      tools: [deletePathTool],
      allow: ["delete_path"],
      audit: new Auditor(join(cwd, "audit.jsonl")),
      permissionMode: "bypass",
    });
    const result = await executor.run(
      { ...ctx(cwd), allowCritical: [critical] },
      { id: "c1", name: "delete_path", arguments: JSON.stringify({ path: "db-password.txt" }) },
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain("hard-block");
    expect(existsSync(critical)).toBe(true);
  });

  test("tool.call records the (redacted) path for the delete class (review)", async () => {
    const cwd = dir();
    writeFileSync(join(cwd, "a.txt"), "x");
    const auditPath = join(cwd, "audit.jsonl");
    const executor = new ToolExecutor({
      tools: [deletePathTool],
      allow: ["delete_path"],
      audit: new Auditor(auditPath),
      permissionMode: "bypass",
    });
    await executor.run(ctx(cwd), {
      id: "c1",
      name: "delete_path",
      arguments: JSON.stringify({ path: "a.txt" }),
    });
    const events = readFileSync(auditPath, "utf8").trim().split("\n")
      .map((line) => JSON.parse(line) as { tipo: string; payload: Record<string, unknown> });
    expect(events.find((event) => event.tipo === "tool.call")?.payload)
      .toMatchObject({ name: "delete_path", paths: ["a.txt"] });
    // audited pair (I-04): the call and the result, without content
    expect(events.find((event) => event.tipo === "tool.result")?.payload)
      .toMatchObject({ name: "delete_path", isError: false });
  });

  test("a missing path returns a typed error with the relative path (review A)", async () => {
    const cwd = dir();
    const result = await deletePathTool.execute({ path: "ghost.txt" }, ctx(cwd));
    expect(result.isError).toBe(true);
    expect(result.output).toContain("path does not exist: ghost.txt");
    expect(result.output).not.toContain(cwd);
  });
});
