import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Auditor } from "../src/audit";
import { classifyPath } from "../src/path-class";
import {
  PATH_HARD_BLOCKED,
  PathHardBlockedError,
  denyDisplayPath,
  pathCandidatesOf,
  resolveArtifactRoot,
  resolveAstroHome,
} from "../src/permissions";
import { ToolExecutor } from "../src/tools/executor";
import { writeFileTool } from "../src/tools/write-file";
import { installNoDockerSpawnMock, isolatedRunCommand, type DockerMock } from "./helpers/docker-mock";

let spawnMock: DockerMock | undefined;
afterEach(() => {
  spawnMock?.restore();
  spawnMock = undefined;
});

describe("helpers do gate de hard-block (ADR-0027, #391 slice 1)", () => {
  test("PATH_HARD_BLOCKED is the stable reason code of the deny", () => {
    expect(PATH_HARD_BLOCKED).toBe("path_hard_blocked");
  });

  test("pathCandidatesOf: input.path e tokens path-like de run_command", () => {
    expect(pathCandidatesOf({ name: "read_file", input: { path: ".env" } })).toEqual([".env"]);
    // move_path declara dois paths (#535): gate e classe crítica veem from e to
    expect(pathCandidatesOf({ name: "move_path", input: { from: "a.txt", to: "keys/b.txt" } }))
      .toEqual(["a.txt", "keys/b.txt"]);
    expect(pathCandidatesOf({ name: "delete_path", input: { path: ".env" } })).toEqual([".env"]);
    // content nunca é tratado como path
    expect(pathCandidatesOf({ name: "write_file", input: { path: "a.txt", content: ".env" } })).toEqual(["a.txt"]);
    expect(pathCandidatesOf({ name: "grep", input: { pattern: ".env", path: "src" } })).toEqual(["src"]);
    expect(pathCandidatesOf({ name: "grep", input: { pattern: "x" } })).toEqual(["."]); // default cwd (review A/B)
    expect(pathCandidatesOf({ name: "run_command", input: { command: "cat .env && ls '~/.ssh' && echo token 2>&1" } }))
      .toEqual([".env", "~/.ssh"]);
    expect(pathCandidatesOf({ name: "run_command", input: { command: "echo oi" } })).toEqual([]);
    expect(pathCandidatesOf({ name: "run_command", input: {} })).toEqual([]);
    expect(pathCandidatesOf({ name: "read_file", input: "só texto" })).toEqual([]);
    expect(pathCandidatesOf({ name: "read_file", input: { path: 42 } })).toEqual([]);
  });

  test("run_command: a path-like token with an embedded critical name classifies hard-block (#263)", () => {
    const cwd = mkdtempSync(join(tmpdir(), "astro-hb-names-"));
    const astroHome = mkdtempSync(join(tmpdir(), "astro-hb-names-home-"));
    const command = "cat mysecret.txt apikey.txt my-token.txt credentials.json keyboard.ts monkey.ts tokenizer.ts";
    const classes = Object.fromEntries(
      pathCandidatesOf({ name: "run_command", input: { command } })
        .map((token) => [token, classifyPath({ cwd, astroHome, realPath: join(cwd, token) })]),
    );
    expect(classes).toEqual({
      "mysecret.txt": "hard-block",
      "apikey.txt": "hard-block",
      "my-token.txt": "hard-block",
      "credentials.json": "hard-block",
      "keyboard.ts": "normal",
      "monkey.ts": "normal",
      "tokenizer.ts": "normal",
    });
  });

  test("pathCandidatesOf: campo `file` de lsp e default cwd de grep/list_dir (review A/B)", () => {
    expect(pathCandidatesOf({ name: "lsp", input: { command: "hover", file: "keys.ts", line: 1, column: 1 } }))
      .toEqual(["keys.ts"]);
    expect(pathCandidatesOf({ name: "list_dir", input: {} })).toEqual(["."]);
  });

  test("PathHardBlockedError has a code, a displayable path and never content", () => {
    const cwd = mkdtempSync(join(tmpdir(), "astro-hb-err-"));
    const inside = new PathHardBlockedError(denyDisplayPath(cwd, ".env"));
    expect(inside.code).toBe(PATH_HARD_BLOCKED);
    expect(inside.message).toContain(".env");
    expect(inside.message).toContain("hard-block");
    expect(inside.message).toContain("bypass");
    const outside = new PathHardBlockedError(denyDisplayPath(cwd, "~/.ssh/id_rsa"));
    expect(outside.message).toContain("<outside cwd>");
    expect(outside.message).not.toContain("PRIVATE");
  });

  test("denyDisplayPath: relative inside the cwd, <outside cwd> outside, ~ expanded", () => {
    const cwd = mkdtempSync(join(tmpdir(), "astro-hb-disp-"));
    expect(denyDisplayPath(cwd, ".env")).toBe(".env");
    expect(denyDisplayPath(cwd, join("sub", ".env"))).toBe(join("sub", ".env"));
    expect(denyDisplayPath(cwd, "sub/../.env")).toBe(".env");
    expect(denyDisplayPath(cwd, "../fora.txt")).toBe("<outside cwd>");
    expect(denyDisplayPath(cwd, join(cwd, "..", "outside.txt"))).toBe("<outside cwd>");
    expect(denyDisplayPath(cwd, "~/.ssh/id_rsa")).toBe("<outside cwd>");
    expect(denyDisplayPath(cwd, "~outro-usuario/x")).toBe("<outside cwd>");
  });

  test("resolveAstroHome/resolveArtifactRoot: env ou defaults", () => {
    expect(resolveAstroHome({})).toBe(join(homedir(), ".astro"));
    expect(resolveAstroHome({ ASTRO_HOME: "   " })).toBe(join(homedir(), ".astro"));
    expect(resolveAstroHome({ ASTRO_HOME: "/tmp/custom-astro-home" })).toBe(resolve("/tmp/custom-astro-home"));
    expect(resolveArtifactRoot({})).toBeNull();
    expect(resolveArtifactRoot({ ASTRO_ARTIFACT_ROOT: "  " })).toBeNull();
    expect(resolveArtifactRoot({ ASTRO_ARTIFACT_ROOT: "/tmp/arts" })).toBe("/tmp/arts");
  });
});

describe("hardBlockGate skips run_command; stays final for file tools (#714)", () => {
  test("write_file on .env is a final gate deny (no prompt); run_command cat .env is asked instead", async () => {
    spawnMock = installNoDockerSpawnMock({ stdout: "ran\n" });
    const mod = await isolatedRunCommand("gate-skip-run-command");
    mod.configureRunCommand({ mode: "host" });
    const cwd = mkdtempSync(join(tmpdir(), "astro-hb-gate-"));
    const requests: unknown[] = [];
    const executor = new ToolExecutor({
      tools: [writeFileTool, mod.runCommandTool],
      allow: ["write_file", "run_command"],
      audit: new Auditor(join(cwd, ".astro", "audit.jsonl")),
      permissionMode: "ask",
      approveTool: (request) => {
        requests.push(request);
        return true;
      },
    });
    const ctx = { cwd, run: "r1", agent: "a", env: { ...process.env } };

    // File tools keep ADR-0027 immutable: the gate denies before any prompt.
    const wf = await executor.run(ctx, {
      id: "w1", name: "write_file", arguments: JSON.stringify({ path: ".env", content: "X=1" }),
    });
    expect(wf.isError).toBe(true);
    expect(wf.code).toBe("path_hard_blocked");

    // run_command path tokens moved to the tool hint: the gate asks, and the
    // approved command runs instead of being denied by the gate.
    const rc = await executor.run(ctx, {
      id: "c1", name: "run_command", arguments: JSON.stringify({ command: "cat .env" }),
    });
    expect(rc.isError).toBeFalsy();
    expect(rc.code).toBeUndefined();
    expect(requests.map((request) => (request as { name: string }).name)).toEqual(["run_command"]);
    expect(spawnMock.calls.filter((cmd) => cmd[0] !== "docker")).toHaveLength(1);
  });
});
