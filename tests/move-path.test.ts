import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Auditor } from "../src/audit";
import type { PermissionMode } from "../src/permissions";
import { ToolExecutor } from "../src/tools/executor";
import { movePathTool } from "../src/tools/move-path";

const dir = () => mkdtempSync(join(tmpdir(), "astro-move-"));
const ctx = (cwd: string) => ({ cwd, run: "r1", agent: "a" });

/** Symlink/junction dentro do cwd apontando para fora; null quando a plataforma recusa criar. */
function escapeLink(cwd: string): string | null {
  const outside = dir();
  writeFileSync(join(outside, "x.txt"), "fora");
  const link = join(cwd, "link");
  try {
    symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
    return outside;
  } catch {
    return null;
  }
}

describe("move_path (#535)", () => {
  test("manifest: edit class, filesystem and from/to/overwrite parameters", () => {
    expect(movePathTool.manifest.name).toBe("move_path");
    expect(movePathTool.manifest.class).toBe("edit");
    expect(movePathTool.manifest.sideEffects).toBe("filesystem");
    expect(movePathTool.manifest.idempotent).toBe(false);
    const params = movePathTool.manifest.parameters as {
      properties: Record<string, unknown>;
      required: string[];
    };
    expect(params.properties).toHaveProperty("from");
    expect(params.properties).toHaveProperty("to");
    expect(params.properties).toHaveProperty("overwrite");
    expect(params.required).toEqual(["from", "to"]);
  });

  test("moves a file and returns the relative path", async () => {
    const cwd = dir();
    writeFileSync(join(cwd, "a.txt"), "conteudo");
    const result = await movePathTool.execute({ from: "a.txt", to: "b.txt" }, ctx(cwd));
    expect(result.isError).toBeFalsy();
    expect(result.output).toContain("a.txt -> b.txt");
    expect(existsSync(join(cwd, "a.txt"))).toBe(false);
    expect(readFileSync(join(cwd, "b.txt"), "utf8")).toBe("conteudo");
  });

  test("moves a directory with the whole tree and creates the destination directories", async () => {
    const cwd = dir();
    mkdirSync(join(cwd, "src", "nested"), { recursive: true });
    writeFileSync(join(cwd, "src", "nested", "a.txt"), "a");
    const result = await movePathTool.execute({ from: "src", to: "deep/lib" }, ctx(cwd));
    expect(result.isError).toBeFalsy();
    expect(existsSync(join(cwd, "src"))).toBe(false);
    expect(readFileSync(join(cwd, "deep", "lib", "nested", "a.txt"), "utf8")).toBe("a");
  });

  test("an existing destination without overwrite is refused and nothing changes", async () => {
    const cwd = dir();
    writeFileSync(join(cwd, "a.txt"), "novo");
    writeFileSync(join(cwd, "b.txt"), "antigo");
    const result = await movePathTool.execute({ from: "a.txt", to: "b.txt" }, ctx(cwd));
    expect(result.isError).toBe(true);
    expect(result.output).toContain("already exists");
    expect(readFileSync(join(cwd, "b.txt"), "utf8")).toBe("antigo");
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("novo");
  });

  test("overwrite: true replaces the destination file", async () => {
    const cwd = dir();
    writeFileSync(join(cwd, "a.txt"), "novo");
    writeFileSync(join(cwd, "b.txt"), "antigo");
    const result = await movePathTool.execute({ from: "a.txt", to: "b.txt", overwrite: true }, ctx(cwd));
    expect(result.isError).toBeFalsy();
    expect(readFileSync(join(cwd, "b.txt"), "utf8")).toBe("novo");
    expect(existsSync(join(cwd, "a.txt"))).toBe(false);
  });

  test("overwrite does not replace a directory (§ I-11: no implicit tree removal)", async () => {
    const cwd = dir();
    mkdirSync(join(cwd, "a"));
    mkdirSync(join(cwd, "b"));
    writeFileSync(join(cwd, "b", "keep.txt"), "keep");
    const result = await movePathTool.execute({ from: "a", to: "b", overwrite: true }, ctx(cwd));
    expect(result.isError).toBe(true);
    expect(result.output).toContain("directory");
    expect(readFileSync(join(cwd, "b", "keep.txt"), "utf8")).toBe("keep");
  });

  test("refuses a destination with .. and an absolute path", async () => {
    const cwd = dir();
    writeFileSync(join(cwd, "a.txt"), "x");
    for (const to of ["../escape.txt", resolve(cwd, "..", "escape.txt"), join(cwd, "inside.txt")]) {
      const result = await movePathTool.execute({ from: "a.txt", to }, ctx(cwd));
      expect(result.isError).toBe(true);
      expect(result.output).toMatch(/outside the working directory|absolute/);
    }
    expect(existsSync(join(cwd, "a.txt"))).toBe(true);
  });

  test("refuses a source outside the cwd and an escaping symlink (I-11)", async () => {
    const cwd = dir();
    writeFileSync(join(cwd, "ok.txt"), "x");
    expect((await movePathTool.execute({ from: "../ok.txt", to: "y.txt" }, ctx(cwd))).isError).toBe(true);
    const outside = escapeLink(cwd);
    if (outside === null) return; // platform without symlink: covered by the `..` case
    for (const from of ["link/x.txt", "link"]) {
      const escaped = await movePathTool.execute({ from, to: "moved" }, ctx(cwd));
      expect(escaped.isError).toBe(true);
      expect(escaped.output).toContain("outside the working directory");
    }
    expect(existsSync(join(cwd, "moved"))).toBe(false);
    expect(readFileSync(join(outside, "x.txt"), "utf8")).toBe("fora");
  });

  test("refuses a no-op and the working directory as the source", async () => {
    const cwd = dir();
    writeFileSync(join(cwd, "a.txt"), "x");
    const noop = await movePathTool.execute({ from: "a.txt", to: "a.txt" }, ctx(cwd));
    expect(noop.isError).toBe(true);
    expect(noop.output).toContain("same path");
    const root = await movePathTool.execute({ from: ".", to: "outro" }, ctx(cwd));
    expect(root.isError).toBe(true);
    expect(root.output).toContain("working directory");
    expect(existsSync(join(cwd, "a.txt"))).toBe(true);
  });

  test("refuses moving .astro (hard-block) and a directory inside itself", async () => {
    const cwd = dir();
    mkdirSync(join(cwd, ".astro"));
    writeFileSync(join(cwd, ".astro", "audit.jsonl"), "{}");
    const reserved = await movePathTool.execute({ from: ".astro", to: "state" }, ctx(cwd));
    expect(reserved.isError).toBe(true);
    expect(reserved.output).toContain("reserved");
    expect(existsSync(join(cwd, ".astro", "audit.jsonl"))).toBe(true);

    mkdirSync(join(cwd, "src"));
    const nested = await movePathTool.execute({ from: "src", to: "src/nested" }, ctx(cwd));
    expect(nested.isError).toBe(true);
    expect(nested.output).toContain("its own source");
    expect(existsSync(join(cwd, "src"))).toBe(true);
  });

  test("a missing source and invalid input return a typed error", async () => {
    const cwd = dir();
    expect((await movePathTool.execute({ from: "ghost.txt", to: "b.txt" }, ctx(cwd))).isError).toBe(true);
    expect((await movePathTool.execute({ from: "", to: "b.txt" }, ctx(cwd))).isError).toBe(true);
    expect((await movePathTool.execute({ from: "a.txt" }, ctx(cwd))).isError).toBe(true);
    expect((await movePathTool.execute("texto", ctx(cwd))).isError).toBe(true);
  });

  test("approval matrix: ask asks, allow-edits and bypass do not (edit class)", async () => {
    const run = async (mode: PermissionMode) => {
      const cwd = dir();
      writeFileSync(join(cwd, "a.txt"), "x");
      let asked = 0;
      const executor = new ToolExecutor({
        tools: [movePathTool],
        allow: ["move_path"],
        audit: new Auditor(join(cwd, "audit.jsonl")),
        permissionMode: mode,
        approveTool: () => {
          asked++;
          return true;
        },
      });
      const result = await executor.run(ctx(cwd), {
        id: "c1",
        name: "move_path",
        arguments: JSON.stringify({ from: "a.txt", to: "b.txt" }),
      });
      return { asked, result, moved: existsSync(join(cwd, "b.txt")) };
    };
    const ask = await run("ask");
    expect(ask).toMatchObject({ asked: 1, moved: true });
    expect(ask.result.isError).toBeFalsy();
    const allowEdits = await run("allow-edits");
    expect(allowEdits).toMatchObject({ asked: 0, moved: true });
    const bypass = await run("bypass");
    expect(bypass).toMatchObject({ asked: 0, moved: true });
  });

  test("overwrite: true asks for approval in allow-edits (destructive, review B1)", async () => {
    const cwd = dir();
    writeFileSync(join(cwd, "a.txt"), "novo");
    writeFileSync(join(cwd, "b.txt"), "antigo");
    let asked = 0;
    const executor = new ToolExecutor({
      tools: [movePathTool],
      allow: ["move_path"],
      audit: new Auditor(join(cwd, "audit.jsonl")),
      permissionMode: "allow-edits",
      approveTool: () => {
        asked++;
        return true;
      },
    });
    const result = await executor.run(ctx(cwd), {
      id: "c1",
      name: "move_path",
      arguments: JSON.stringify({ from: "a.txt", to: "b.txt", overwrite: true }),
    });
    expect(asked).toBe(1);
    expect(result.isError).toBeFalsy();
    expect(readFileSync(join(cwd, "b.txt"), "utf8")).toBe("novo");
  });

  test("overwrite: true keeps the destination in .bak before replacing (review B1)", async () => {
    const cwd = dir();
    writeFileSync(join(cwd, "a.txt"), "novo");
    writeFileSync(join(cwd, "b.txt"), "antigo");
    const result = await movePathTool.execute({ from: "a.txt", to: "b.txt", overwrite: true }, ctx(cwd));
    expect(result.isError).toBeFalsy();
    expect(result.output).toContain(".bak");
    const backups = readdirSync(cwd).filter((name) => name.startsWith("b.txt.") && name.endsWith(".bak"));
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(cwd, backups[0] as string), "utf8")).toBe("antigo");
    expect(readFileSync(join(cwd, "b.txt"), "utf8")).toBe("novo");
  });

  test("a junction as source cannot go inside its own target (review B2)", async () => {
    const cwd = dir();
    mkdirSync(join(cwd, "src"));
    writeFileSync(join(cwd, "src", "keep.txt"), "x");
    try {
      symlinkSync(join(cwd, "src"), join(cwd, "link"), process.platform === "win32" ? "junction" : "dir");
    } catch {
      return; // platform without links: covered by the real-directory case
    }
    const result = await movePathTool.execute({ from: "link", to: "link/sub" }, ctx(cwd));
    expect(result.isError).toBe(true);
    expect(result.output).toContain("its own source");
    expect(readFileSync(join(cwd, "src", "keep.txt"), "utf8")).toBe("x");
  });

  test("allow-critical does not authorize moving a hard-block (decision: only point read/write)", async () => {
    const cwd = dir();
    // *Configurable* critical name: the gate's allow-critical releases it, the tool does not obey.
    const critical = join(cwd, "db-password.txt");
    writeFileSync(critical, "valor-sintetico\n");
    const result = await movePathTool.execute(
      { from: "db-password.txt", to: "x.txt" },
      { ...ctx(cwd), allowCritical: [critical] },
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain("hard-block");
    expect(existsSync(critical)).toBe(true);
  });

  test("tool.call records the (redacted) paths for the edit class (review)", async () => {
    const cwd = dir();
    writeFileSync(join(cwd, "a.txt"), "x");
    const auditPath = join(cwd, "audit.jsonl");
    const executor = new ToolExecutor({
      tools: [movePathTool],
      allow: ["move_path"],
      audit: new Auditor(auditPath),
      permissionMode: "bypass",
    });
    await executor.run(ctx(cwd), {
      id: "c1",
      name: "move_path",
      arguments: JSON.stringify({ from: "a.txt", to: "b.txt" }),
    });
    const events = readFileSync(auditPath, "utf8").trim().split("\n")
      .map((line) => JSON.parse(line) as { tipo: string; payload: Record<string, unknown> });
    expect(events.find((event) => event.tipo === "tool.call")?.payload)
      .toMatchObject({ name: "move_path", paths: ["a.txt", "b.txt"] });
    // audited pair (I-04): the call and the result, without content
    expect(events.find((event) => event.tipo === "tool.result")?.payload)
      .toMatchObject({ name: "move_path", isError: false });
  });

  test("refuses moving a tree with .env and leaves everything intact (review B3)", async () => {
    const cwd = dir();
    mkdirSync(join(cwd, "app"));
    writeFileSync(join(cwd, "app", ".env"), "CHAVE=sintetica\n");
    writeFileSync(join(cwd, "app", "notes.txt"), "x");
    const result = await movePathTool.execute({ from: "app", to: "public" }, ctx(cwd));
    expect(result.isError).toBe(true);
    expect(result.output).toContain("hard-block");
    expect(existsSync(join(cwd, "app", ".env"))).toBe(true);
    expect(existsSync(join(cwd, "app", "notes.txt"))).toBe(true);
    expect(existsSync(join(cwd, "public"))).toBe(false);
  });

  test("refuses moving a tree containing protectedPaths relative to the cwd (review B3)", async () => {
    const cwd = dir();
    mkdirSync(join(cwd, "app"));
    writeFileSync(join(cwd, "app", "keep.json"), "{}");
    writeFileSync(join(cwd, "app", "notes.txt"), "x");
    const result = await movePathTool.execute(
      { from: "app", to: "public" },
      { ...ctx(cwd), protectedPaths: ["app/keep.json"] },
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain("hard-block");
    expect(existsSync(join(cwd, "app", "keep.json"))).toBe(true);
    expect(existsSync(join(cwd, "public"))).toBe(false);
  });

  test("a destination that is already a directory with a hard-block is refused and intact (review B3)", async () => {
    const cwd = dir();
    mkdirSync(join(cwd, "app"));
    writeFileSync(join(cwd, "app", "notes.txt"), "x");
    mkdirSync(join(cwd, "public"));
    writeFileSync(join(cwd, "public", ".env"), "CHAVE=sintetica\n");
    const result = await movePathTool.execute({ from: "app", to: "public" }, ctx(cwd));
    expect(result.isError).toBe(true);
    expect(existsSync(join(cwd, "public", ".env"))).toBe(true);
    expect(existsSync(join(cwd, "app", "notes.txt"))).toBe(true);
  });

  test("a destination under a hard-block directory is refused (review B3)", async () => {
    const cwd = dir();
    writeFileSync(join(cwd, "a.txt"), "x");
    mkdirSync(join(cwd, "keys"));
    const result = await movePathTool.execute({ from: "a.txt", to: "keys/novo.txt" }, ctx(cwd));
    expect(result.isError).toBe(true);
    expect(result.output).toContain("hard-block");
    expect(existsSync(join(cwd, "a.txt"))).toBe(true);
    expect(existsSync(join(cwd, "keys", "novo.txt"))).toBe(false);
  });

  test("an FS error does not echo the raw OS text and cites only the relative path (review B4)", async () => {
    const cwd = dir();
    writeFileSync(join(cwd, "a.txt"), "x");
    writeFileSync(join(cwd, "blob"), "sou um arquivo");
    const result = await movePathTool.execute({ from: "a.txt", to: "blob/x.txt" }, ctx(cwd));
    expect(result.isError).toBe(true);
    expect(result.output).toContain("crosses a file");
    expect(result.output).toContain("blob/x.txt");
    expect(result.output).not.toContain(cwd); // nada de path absoluto do SO
    expect(result.output).not.toContain("EEXIST");
    expect(existsSync(join(cwd, "a.txt"))).toBe(true);
  });
});
