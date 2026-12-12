/**
 * The temporary directory registry must be safe to import outside the test
 * runner (#967).
 *
 * `scripts/subagent-smoke.ts` imports `tests/integration/helpers.ts`, which
 * imports this module. Run as a script, `bun:test` rejects a module-scope
 * `afterAll()` and the script never starts.
 */
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";

const registry = join(import.meta.dir, "tmp.ts");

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
