/**
 * The temporary directory registry must be safe to import outside the test
 * runner (#967) and every test fixture must be created through it (#1037).
 *
 * `scripts/subagent-smoke.ts` imports `tests/integration/helpers.ts`, which
 * imports this module. Run as a script, `bun:test` rejects a module-scope
 * `afterAll()` and the script never starts.
 */
import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const registry = join(import.meta.dir, "tmp.ts");
const testsRoot = import.meta.dir;

/** Blanks comments and string/template literals while keeping line numbers. */
function stripCommentsAndStrings(source: string): string {
  let out = "";
  let quote: string | null = null;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (quote) {
      if (ch === "\\") { out += "  "; i++; continue; }
      if (ch === quote) { quote = null; out += ch; continue; }
      out += ch === "\n" ? "\n" : " ";
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") { out += " "; i++; }
      continue;
    }
    if (ch === "/" && next === "*") {
      out += "  "; i++;
      while (i + 1 < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        out += source[i] === "\n" ? "\n" : " ";
        i++;
      }
      out += "  "; i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") { quote = ch; out += ch; continue; }
    out += ch;
  }
  return out;
}

/** Ignores comments/strings; catches imports, aliases and multi-line calls. */
function rawMkdtempOffenses(file: string, source: string): string[] {
  const code = stripCommentsAndStrings(source);
  const names = new Set<string>(["mkdtempSync"]);
  for (const imp of code.matchAll(/\bimport\s*\{([^}]*)\}\s*from\s*["'][^"']*["']/g)) {
    for (const part of imp[1]!.split(",")) {
      const alias = /^\s*mkdtempSync\s+as\s+([A-Za-z0-9_$]+)\s*$/.exec(part);
      if (alias) names.add(alias[1]!);
    }
  }
  const patterns = [/\bmkdtempSync\b/g];
  for (const name of names) {
    if (name !== "mkdtempSync") patterns.push(new RegExp(`(?<![A-Za-z0-9_$])${name.replace(/\$/g, "\\$")}\\s*\\(`, "g"));
  }
  const lines = new Set<number>();
  for (const pattern of patterns) {
    for (const match of code.matchAll(pattern)) {
      lines.add(code.slice(0, match.index).split("\n").length);
    }
  }
  return [...lines].sort((a, b) => a - b).map((line) => `${relative(testsRoot, file)}:${line}`);
}

/** Lists every TypeScript test source under `tests/`. */
function listTestSources(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listTestSources(full));
    } else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) {
      files.push(full);
    }
  }
  return files;
}

test("test sources create temp fixtures through makeTmpDir(), not raw mkdtempSync (#1037)", () => {
  const allowed = new Set([registry, join(testsRoot, "tmp-registry.test.ts")]);
  const offenders = listTestSources(testsRoot)
    .filter((file) => !allowed.has(file))
    .flatMap((file) => rawMkdtempOffenses(file, readFileSync(file, "utf8")));
  expect(offenders).toEqual([]);
});

test("guard scanner ignores comments/strings but catches aliases and split calls", () => {
  const clean = `// mkdtempSync(join(tmpdir(), "x"))\nconst s = "mkdtempSync(";`;
  expect(rawMkdtempOffenses("clean.ts", clean)).toEqual([]);
  const alias = `import { mkdtempSync as m } from "node:fs";\nm("x");`;
  expect(rawMkdtempOffenses("alias.ts", alias)).toHaveLength(2);
  const split = `import { mkdtempSync } from "node:fs";\nmkdtempSync\n("x");`;
  expect(rawMkdtempOffenses("split.ts", split)).toHaveLength(2);
});

/** Imports the registry in a plain Bun process (no test runner). */
async function importOutsideRunner(): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([process.execPath, "-e", `await import(${JSON.stringify(registry)});`], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  const code = await proc.exited;
  return { code, stdout, stderr };
}

test("importing the temp registry outside the test runner does not throw (#967)", async () => {
  const result = await importOutsideRunner();
  expect(result.stderr).not.toContain("afterAll() outside of the test runner");
  expect(result.code).toBe(0);
});

test("a directory created outside the test runner is removed on process exit (#967)", async () => {
  // The child prints the directory path on stdout: no shared marker file in the
  // source tree, so concurrent runs cannot overwrite each other.
  const script = `
    const { makeTmpDir } = await import(${JSON.stringify(registry)});
    console.log(makeTmpDir("astro-registry-probe-"));
  `;
  const proc = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
  const stdout = await new Response(proc.stdout).text();
  const code = await proc.exited;
  expect(code).toBe(0);
  const dir = stdout.trim();
  expect(dir).not.toBe("");
  expect(existsSync(dir)).toBe(false);
});
