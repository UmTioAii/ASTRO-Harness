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
const RAW_MKDTEMP = /(?<![A-Za-z0-9_$])mkdtempSync\s*\(/;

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
  const offenders: string[] = [];
  for (const file of listTestSources(testsRoot)) {
    if (allowed.has(file)) continue;
    const lines = readFileSync(file, "utf8").split(/\r?\n/);
    lines.forEach((line, index) => {
      if (RAW_MKDTEMP.test(line)) offenders.push(`${relative(testsRoot, file)}:${index + 1}: ${line.trim()}`);
    });
  }
  expect(offenders).toEqual([]);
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
