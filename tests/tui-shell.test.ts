import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auditor } from "../src/audit";
import { processAlive } from "../src/file-lock";
import { createShellRunner } from "../src/tui/shell";
import {
  configureRunCommand,
  isRunCommandSandboxEnabled,
  resolveRunCommandMode,
} from "../src/tools/run-command";
import { installDockerSpawnMock, installNoDockerSpawnMock, type DockerMock } from "./helpers/docker-mock";

// Slice 4b: os testes rodam só via docker (mock) — o host nunca executa o comando.
let mock: DockerMock;
beforeEach(() => {
  mock = installDockerSpawnMock();
});
afterEach(() => mock.restore());

function config(tools: string[], credentialRef = "KEY", sandbox = true, withTools = true, mode?: "bypass" | "allow-edits" | "ask") {
  const cwd = mkdtempSync(join(tmpdir(), "astro-shell-"));
  const configPath = join(cwd, "astro.config.json");
  writeFileSync(configPath, JSON.stringify({
    providers: { p: { kind: "openai-compat", baseUrl: "http://127.0.0.1:1/v1", credentialRef } },
    models: [{ provider: "p", id: "m1", tags: ["writing-code"], context: 4096 }],
    agent: { model: "p/m1", maxSteps: 2, tools },
    ...(withTools ? { tools: { run_command: { sandbox } } } : {}),
    ...(mode === undefined ? {} : { permissions: { mode } }),
    paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
  }));
  return { cwd, configPath };
}

const slowCommand = process.platform === "win32" ? "ping -n 10 127.0.0.1" : "sleep 5";

describe("!cmd da TUI (T2, #63)", () => {
  afterEach(() => {
    configureRunCommand({ sandbox: false });
  });

  test("sem seção tools: host por padrão, sem probe de Docker (#474, #599)", async () => {
    const { cwd, configPath } = config(["run_command"], "KEY", false, false);
    // approveTool permite atravessar o gate fail-closed (#259)
    const shell = createShellRunner({ approveTool: () => true, configPath, cwd, env: process.env });
    expect(shell.enabled).toBe(true);
    expect(isRunCommandSandboxEnabled()).toBe(false); // host não é "Docker-only"
    expect(resolveRunCommandMode(undefined)).toBe("host");
    // Docker do mock está disponível, mas o host não o usa.
    mock.restore();
    mock = installDockerSpawnMock(() => "docker-should-not-run");
    const result = await shell.run("echo astro-shell-default");
    expect(mock.runCalls).toHaveLength(0);
    expect(result.isError).toBeFalsy();
    expect(result.output).toContain("astro-shell-default");
  });

  test("executa via run_command quando está na allowlist e audita", async () => {
    const { cwd, configPath } = config(["run_command"]);
    const shell = createShellRunner({ approveTool: () => true, configPath, cwd, env: process.env });
    expect(shell.enabled).toBe(true);
    const result = await shell.run("echo astro-shell");
    expect(result.isError).toBe(false);
    expect(result.output).toContain("astro-shell");
    expect(existsSync(join(cwd, ".astro", "audit.jsonl"))).toBe(true);
  });

  test("!cmd emite security.allowlist_applied no load (allow-sensitive)", async () => {
    const { cwd, configPath } = config(["run_command"]);
    const shell = createShellRunner({
      approveTool: () => true, configPath, cwd, env: process.env, allowSensitive: ["*.md"],
    });
    const first = await shell.run("echo astro-allow");
    const second = await shell.run("echo astro-allow-2");
    expect(first.isError).toBe(false);
    expect(second.isError).toBe(false);
    const events = new Auditor(join(cwd, ".astro", "audit.jsonl")).readAll();
    expect(events.filter((event) => event.tipo === "security.allowlist_applied"
      && (event.payload as { rule?: string }).rule === "allow-sensitive")).toHaveLength(1);
  });

  test("sem allowlist fica desabilitado e não executa nada", async () => {
    const { cwd, configPath } = config(["read_file"]);
    const shell = createShellRunner({ approveTool: () => true, configPath, cwd, env: process.env });
    expect(shell.enabled).toBe(false);
    const result = await shell.run("echo x > denied.txt");
    expect(result.isError).toBe(true);
    expect(result.output).toContain("allowlist");
    expect(existsSync(join(cwd, "denied.txt"))).toBe(false);
  });

  test("comando vazio e falha do shell viram erro sem quebrar", async () => {
    const { cwd, configPath } = config(["run_command"]);
    const shell = createShellRunner({ approveTool: () => true, configPath, cwd, env: process.env });
    expect(await shell.run("   ")).toMatchObject({ isError: true });
    const failed = await shell.run("comando-que-nao-existe-astro");
    expect(failed.isError).toBe(true);
    expect(failed.output.length).toBeGreaterThan(0);
  });

  test("não expõe credentialRef que não casa com SECRET_ENV", async () => {
    const { cwd, configPath } = config(["run_command"], "MY_API");
    const shell = createShellRunner({ approveTool: () => true, configPath, cwd, env: { ...process.env, MY_API: "hunter2-abc" } });
    const command = process.platform === "win32" ? "echo %MY_API%" : "printenv MY_API";
    const result = await shell.run(command);
    expect(result.output).not.toContain("hunter2-abc");
  });

  test("abortar o sinal encerra o comando em vez de esperar o timeout", async () => {
    const { cwd, configPath } = config(["run_command"]);
    const shell = createShellRunner({ approveTool: () => true, configPath, cwd, env: process.env });
    const controller = new AbortController();
    const started = Date.now();
    setTimeout(() => controller.abort(), 50);
    const result = await shell.run(slowCommand, controller.signal);
    expect(result.isError).toBe(true);
    expect(result.output).toContain("cancelled");
    expect(Date.now() - started).toBeLessThan(4000);
  });
});

describe("!cmd segue o modo de permissão resolvido, por comando (#557)", () => {
  afterEach(() => {
    configureRunCommand({ sandbox: false });
    delete process.env.ASTRO_PERMISSION_MODE;
  });

  test("modo bypass da config: executa sem aprovador e sem perguntar", async () => {
    const { cwd, configPath } = config(["run_command"], "KEY", true, true, "bypass");
    // Sem approveTool algum: em bypass o gate não pode cair no fail-closed de ask.
    const shell = createShellRunner({ configPath, cwd, env: process.env });
    const result = await shell.run("echo astro-bypass-557");
    expect(result.isError).toBe(false);
    expect(result.output).toContain("astro-bypass-557");
    expect(result.output).not.toContain("permissão negada");
  });

  test("ASTRO_PERMISSION_MODE=bypass no env vence a config ask (D-24)", async () => {
    const { cwd, configPath } = config(["run_command"], "KEY", true, true, "ask");
    const shell = createShellRunner({
      configPath, cwd, env: { ...process.env, ASTRO_PERMISSION_MODE: "bypass" },
    });
    const result = await shell.run("echo astro-env-bypass-557");
    expect(result.isError).toBe(false);
    expect(result.output).toContain("astro-env-bypass-557");
  });

  test("modo ask da config: pergunta por comando (ação shell) e negar bloqueia", async () => {
    const { cwd, configPath } = config(["run_command"], "KEY", true, true, "ask");
    const seen: string[] = [];
    const shell = createShellRunner({
      configPath, cwd, env: process.env,
      approveTool: (request) => {
        seen.push(`${request.name}:${request.action}:${request.mode}`);
        return false;
      },
    });
    const denied = await shell.run("echo astro-deny-557");
    expect(seen).toEqual(["run_command:shell:ask"]);
    expect(denied.isError).toBe(true);
    expect(denied.output).toContain("permission denied");
    // Aprovando, o mesmo comando executa:
    const shellOk = createShellRunner({ configPath, cwd, env: process.env, approveTool: () => true });
    const ok = await shellOk.run("echo astro-ask-557");
    expect(ok.isError).toBe(false);
    expect(ok.output).toContain("astro-ask-557");
  });

  test("modo allow-edits da config: shell continua pedindo aprovação (MATRIX)", async () => {
    const { cwd, configPath } = config(["run_command"], "KEY", true, true, "allow-edits");
    let asked = 0;
    const shell = createShellRunner({
      configPath, cwd, env: process.env,
      approveTool: () => { asked += 1; return true; },
    });
    const result = await shell.run("echo astro-edits-557");
    expect(asked).toBe(1); // allow-edits não cobre a ação shell
    expect(result.isError).toBe(false);
    expect(result.output).toContain("astro-edits-557");
  });

  test("permissionMode explícito (runtime /mode) vence a config e é reavaliado por run", async () => {
    const { cwd, configPath } = config(["run_command"], "KEY", true, true, "ask");
    let asked = 0;
    let mode: "ask" | "bypass" = "ask";
    const shell = createShellRunner({
      configPath, cwd, env: process.env,
      approveTool: () => { asked += 1; return true; },
      permissionMode: () => mode,
    });
    const denied = await shell.run("echo astro-mode-ask-557");
    expect(asked).toBe(1); // ask perguntou
    expect(denied.isError).toBe(false);
    mode = "bypass"; // /mode bypass em runtime
    const bypassed = await shell.run("echo astro-mode-bypass-557");
    expect(asked).toBe(1); // bypass não perguntou de novo
    expect(bypassed.isError).toBe(false);
    expect(bypassed.output).toContain("astro-mode-bypass-557");
  });
});

// The explicit timeout keeps the failed path reachable: the default 5s per-test
// timeout would expire inside the death poll, before the assertion and the
// cleanup, and a failing run would leave the child behind. The worst case is 5s
// to read the PID plus 5s to see it die, well under the budget, and the child's
// own 30s timer bounds any run that stretches past it.
test("abortar mata o processo filho, não só o shell", async () => {
  const { cwd, configPath } = config(["run_command"]);
  const shell = createShellRunner({ approveTool: () => true, configPath, cwd, env: process.env });
  // The PID is published atomically: a reader never sees a partial number, so
  // the probe below always targets the child and never an unrelated PID.
  writeFileSync(
    join(cwd, "slow.js"),
    'const fs = require("fs"); fs.writeFileSync("child.pid.tmp", String(process.pid)); fs.renameSync("child.pid.tmp", "child.pid"); setTimeout(() => {}, 30000);',
    "utf8",
  );
  const controller = new AbortController();
  const pending = shell.run("bun slow.js", controller.signal);
  let childPid: number | undefined;
  for (let i = 0; i < 100 && childPid === undefined; i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    try {
      const raw = readFileSync(join(cwd, "child.pid"), "utf8").trim();
      // Digits only: a PID is written as a decimal integer, so anything else
      // (empty, exponent form, a partial read) is not a PID.
      if (/^\d+$/.test(raw)) {
        const pid = Number(raw);
        if (Number.isInteger(pid) && pid > 0) childPid = pid;
      }
    } catch {
      // not written yet
    }
  }
  // The abort and the cleanup are armed before any assertion that can fail, so
  // a failed test never leaves the shell or the child running.
  try {
    expect(childPid).toBeDefined();
    const pid = childPid!;
    expect(processAlive(pid)).toBe(true);
    controller.abort();
    const result = await pending;
    expect(result.output).toContain("cancelled");
    // The tree kill goes through `taskkill /T` on Windows: the child can outlive
    // the shell by a few hundred ms, so a fixed window races the runner. Poll
    // until the child is gone instead of assuming a deadline. `processAlive`
    // reads EPERM as "still there", so a permission error cannot pass as death.
    let alive = true;
    for (let i = 0; i < 100 && alive; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      alive = processAlive(pid);
    }
    expect(alive).toBe(false);
  } finally {
    controller.abort();
    // If the tree kill regressed, the child would stay alive until its 30s timer.
    // The PID is the one the child published and the test confirmed alive, so the
    // kill targets the fixture; only an OS PID reuse inside the few ms between the
    // last probe and here could redirect it.
    if (childPid !== undefined && processAlive(childPid)) {
      try {
        process.kill(childPid, "SIGKILL");
      } catch {
        // already gone
      }
    }
  }
}, { timeout: 30_000 });
describe("!cmd always approval reloads the project layer (#599)", () => {
  test("one runner: the second identical command does not prompt", async () => {
    mock.restore();
    mock = installNoDockerSpawnMock({ stdout: "ok\n" });
    const { cwd, configPath } = config(["run_command"], "KEY", false, false, "ask");
    writeFileSync(configPath, JSON.stringify({
      ...JSON.parse(readFileSync(configPath, "utf8")),
      shell: { rules: [{ match: "*", effect: "ask" }] },
    }));
    let prompts = 0;
    const shell = createShellRunner({
      configPath, cwd, env: process.env,
      approveTool: () => { prompts++; return "always"; },
    });
    const first = await shell.run("echo ok");
    expect(first.isError).toBe(false);
    expect(prompts).toBe(1);
    const saved = JSON.parse(readFileSync(configPath, "utf8")) as { shell?: { approvals?: unknown } };
    expect(saved.shell?.approvals).toEqual([{ match: "echo *", effect: "allow" }]);
    const second = await shell.run("echo ok");
    expect(second.isError).toBe(false);
    expect(prompts).toBe(1); // the runner sees the saved approval; no second prompt
  });
});

describe("!cmd reload fails closed when the config cannot be re-read (#650)", () => {
  test("a deny written just before a corrupt read still blocks the command", async () => {
    mock.restore();
    mock = installNoDockerSpawnMock({ stdout: "ran\n" });
    const { cwd, configPath } = config(["run_command"], "KEY", false, false);
    const write = (shell: unknown): void => writeFileSync(configPath, JSON.stringify({
      ...JSON.parse(readFileSync(configPath, "utf8")),
      shell,
    }));
    write({ rules: [{ match: "*", effect: "allow" }] });
    const shell = createShellRunner({ configPath, cwd, env: process.env });
    write({ rules: [{ match: "*", effect: "ask" }, { match: "echo *", effect: "deny" }] });
    const narrowed = await shell.run("echo ok");
    expect(narrowed.isError).toBe(true);
    // #714: the deny became an ask and, with no approver, it fails closed; the
    // block reason rides the audit, never the command.
    expect(narrowed.output).not.toContain("ran");
    const narrowedEvents = readFileSync(join(cwd, ".astro/audit.jsonl"), "utf8")
      .trim().split("\n").map((line) => JSON.parse(line) as { tipo: string; payload: Record<string, unknown> });
    expect(narrowedEvents.some((event) => event.tipo === "permission.decision"
      && event.payload.decision === "deny" && event.payload.reason === "shell_rule_denied")).toBe(true);
    writeFileSync(configPath, "{ broken");
    const corrupted = await shell.run("echo ok");
    expect(corrupted.isError).toBe(true);
    expect(corrupted.output).toContain("config_unreadable");
    expect(corrupted.output).not.toContain("ran");
  });

  test("a corrupt read never reuses the previous allow", async () => {
    mock.restore();
    mock = installNoDockerSpawnMock({ stdout: "ran\n" });
    const { cwd, configPath } = config(["run_command"], "KEY", false, false);
    writeFileSync(configPath, JSON.stringify({
      ...JSON.parse(readFileSync(configPath, "utf8")),
      shell: { rules: [{ match: "*", effect: "allow" }] },
    }));
    const shell = createShellRunner({ configPath, cwd, env: process.env });
    writeFileSync(configPath, "{ broken");
    const next = await shell.run("echo ok");
    expect(next.isError).toBe(true);
    expect(next.output).toContain("config_unreadable");
    expect(next.output).not.toContain("ran");
    const events = readFileSync(join(cwd, ".astro/audit.jsonl"), "utf8")
      .trim().split("\n").map((line) => JSON.parse(line) as { tipo: string; payload: Record<string, unknown> });
    expect(events).toContainEqual(expect.objectContaining({
      tipo: "host_shell.decision",
      payload: expect.objectContaining({ effect: "deny", origin: "config", reason: expect.stringContaining("config_unreadable") }),
    }));
  });

  test("switching shell.mode to off mid-session refuses the next command", async () => {
    mock.restore();
    mock = installNoDockerSpawnMock({ stdout: "ran\n" });
    const { cwd, configPath } = config(["run_command"], "KEY", false, false);
    const write = (shell: unknown): void => writeFileSync(configPath, JSON.stringify({
      ...JSON.parse(readFileSync(configPath, "utf8")),
      shell,
    }));
    write({ rules: [{ match: "*", effect: "allow" }] });
    const shell = createShellRunner({ configPath, cwd, env: process.env });
    const before = await shell.run("echo ok");
    expect(before.isError).toBe(false);
    write({ mode: "off", rules: [{ match: "*", effect: "allow" }] });
    const after = await shell.run("echo ok");
    expect(after.isError).toBe(true);
    expect(after.output).toContain("sandbox_required_for_shell");
  });
});

describe("!cmd reload covers agent.tools (#650)", () => {
  test("removing run_command from agent.tools mid-session refuses the next command", async () => {
    mock.restore();
    mock = installNoDockerSpawnMock({ stdout: "ran\n" });
    const { cwd, configPath } = config(["run_command"], "KEY", false, false);
    const shell = createShellRunner({ configPath, cwd, env: process.env, approveTool: () => true });
    const raw = JSON.parse(readFileSync(configPath, "utf8")) as { agent: { tools: string[] } };
    raw.agent.tools = [];
    writeFileSync(configPath, JSON.stringify(raw));
    const result = await shell.run("echo blocked");
    expect(result.isError).toBe(true);
    expect(result.output).toContain("agent.tools");
    expect(result.output).not.toContain("ran");
    const events = readFileSync(join(cwd, ".astro/audit.jsonl"), "utf8")
      .trim().split("\n").map((line) => JSON.parse(line) as { tipo: string; payload: Record<string, unknown> });
    expect(events).toContainEqual(expect.objectContaining({
      tipo: "host_shell.decision",
      payload: expect.objectContaining({ effect: "deny", origin: "config", reason: "tool_not_allowed" }),
    }));
  });
});

describe("!cmd approval names the prefix always will save (#650)", () => {
  async function promptOnHost(command: string) {
    mock.restore();
    mock = installNoDockerSpawnMock({ stdout: "ran\n" });
    const { cwd, configPath } = config(["run_command"], "KEY", false, false, "ask");
    let detail: { kind: string; value: string; saves?: string } | undefined;
    const shell = createShellRunner({
      configPath, cwd, env: process.env,
      approveTool: (request) => { detail = request.detail; return false; },
    });
    const result = await shell.run(command);
    return { detail, result };
  }
  test("a single uncovered subcommand shows its saved pattern in the prompt", async () => {
    const { detail, result } = await promptOnHost("git push origin main");
    expect(result.isError).toBe(true);
    expect(detail?.value).toBe("git push origin main");
    expect(detail?.saves).toBe("git push *");
  });

  test("no pattern is named when always cannot save the decision", async () => {
    const { detail } = await promptOnHost("git push origin main && echo ok");
    expect(detail?.saves).toBeUndefined();
  });

  test("a pattern containing a secret is never named", async () => {
    const secret = ["s", "k", "-"].join("") + "live-abcdefghijklmnop";
    const { detail } = await promptOnHost(`${secret} echo ok`);
    expect(detail?.saves).toBeUndefined();
    expect(JSON.stringify(detail)).not.toContain(secret);
  });

  test("the Docker transport does not name a pattern it cannot persist", async () => {
    const { cwd, configPath } = config(["run_command"], "KEY", true, true, "ask");
    let detail: { kind: string; value: string; saves?: string } | undefined;
    const shell = createShellRunner({
      configPath, cwd, env: process.env,
      approveTool: (request) => { detail = request.detail; return false; },
    });
    const result = await shell.run("git push origin main");
    expect(result.isError).toBe(true);
    expect(detail?.value).toContain("git push origin main");
    expect(detail?.saves).toBeUndefined();
  });
});

describe("!cmd fail-closed reload (#650)", () => {
  test("a project config deleted mid-session denies instead of loading defaults", async () => {
    mock.restore();
    mock = installNoDockerSpawnMock({ stdout: "ran\n" });
    const { cwd, configPath } = config(["run_command"], "KEY", false, false);
    const shell = createShellRunner({
      configPath, cwd, allowMissingConfig: true,
      env: { ...process.env, ASTRO_NO_GLOBAL_CONFIG: "1", OPENAI_API_KEY: "env-key", OPENAI_MODEL: "gpt-5" },
    });
    unlinkSync(configPath);
    const result = await shell.run("echo ok");
    expect(result.isError).toBe(true);
    expect(result.output).toContain("config_unreadable");
    expect(result.output).not.toContain("ran");
  });

  test("a mode change is honored on the next run, not the creation snapshot", async () => {
    mock.restore();
    mock = installNoDockerSpawnMock({ stdout: "ran\n" });
    const { cwd, configPath } = config(["run_command"], "KEY", false, false);
    const writeMode = (mode: string): void => writeFileSync(configPath, JSON.stringify({
      ...JSON.parse(readFileSync(configPath, "utf8")),
      permissions: { mode },
    }));
    writeMode("bypass");
    const shell = createShellRunner({
      configPath, cwd,
      env: process.env,
    });
    const first = await shell.run("echo ok");
    expect(first.isError).toBe(false);
    writeMode("ask");
    const second = await shell.run("echo ok");
    expect(second.isError).toBe(true);
  });

  test("a runner disabled at creation still audits the runtime mode", async () => {
    mock.restore();
    mock = installNoDockerSpawnMock({ stdout: "ran\n" });
    const { cwd, configPath } = config([], "KEY", false, false);
    let mode: "ask" | "bypass" = "ask";
    const shell = createShellRunner({ configPath, cwd, env: process.env, permissionMode: () => mode });
    expect(shell.enabled).toBe(false);
    mode = "bypass";
    const result = await shell.run("echo ok");
    expect(result.isError).toBe(true);
    const events = readFileSync(join(cwd, ".astro/audit.jsonl"), "utf8")
      .trim().split("\n").map((line) => JSON.parse(line) as { tipo: string; payload: Record<string, unknown> });
    expect(events).toContainEqual(expect.objectContaining({
      tipo: "host_shell.decision",
      payload: expect.objectContaining({
        effect: "deny", origin: "config", reason: "tool_not_allowed", permissionMode: "bypass",
      }),
    }));
  });

  test("the disabled transport does not name a pattern it cannot persist", async () => {
    const { cwd, configPath } = config(["run_command"], "KEY", false, true, "ask");
    let detail: { kind: string; value: string; saves?: string } | undefined;
    const shell = createShellRunner({
      configPath, cwd, env: process.env,
      approveTool: (request) => { detail = request.detail; return false; },
    });
    const result = await shell.run("git push origin main");
    expect(result.isError).toBe(true);
    expect(detail?.value).toBe("git push origin main");
    expect(detail?.saves).toBeUndefined();
  });

  test("a config deny audits the transport of the last successful read (#650)", async () => {
    mock.restore();
    mock = installDockerSpawnMock(() => "ran\n");
    const { cwd, configPath } = config(["run_command"], "KEY", false, false);
    const raw = readFileSync(configPath, "utf8");
    const shell = createShellRunner({ configPath, cwd, env: process.env, approveTool: () => true });
    expect((await shell.run("echo ok")).isError).toBe(false);
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    parsed.tools = { run_command: { sandbox: true } };
    writeFileSync(configPath, JSON.stringify(parsed));
    expect((await shell.run("echo ok")).isError).toBe(false);
    writeFileSync(configPath, "{ broken");
    expect((await shell.run("echo ok")).isError).toBe(true);
    const events = readFileSync(join(cwd, ".astro/audit.jsonl"), "utf8")
      .trim().split("\n").map((line) => JSON.parse(line) as { tipo: string; payload: Record<string, unknown> });
    expect(events).toContainEqual(expect.objectContaining({
      tipo: "host_shell.decision",
      payload: expect.objectContaining({ reason: "config_unreadable", transport: "docker" }),
    }));
  });

  test("a provider first seen mid-session stays secret after removal (#650)", async () => {
    mock.restore();
    mock = installNoDockerSpawnMock({ stdout: "ran\n" });
    const { cwd, configPath } = config(["run_command"], "OTHER_REF", false, false);
    const raw = readFileSync(configPath, "utf8");
    const shell = createShellRunner({
      configPath, cwd,
      env: { ...process.env, ACME_VAULT_REF: "s3cr3t-value" },
      approveTool: () => true,
    });
    expect((await shell.run("echo ok")).isError).toBe(false);
    writeFileSync(configPath, raw.replace('"OTHER_REF"', '"ACME_VAULT_REF"'));
    expect((await shell.run("echo ok")).isError).toBe(false);
    expect(mock.hostEnvs.at(-1)?.ACME_VAULT_REF).toBeUndefined();
    writeFileSync(configPath, raw);
    expect((await shell.run("echo ok")).isError).toBe(false);
    expect(mock.hostEnvs.at(-1)?.ACME_VAULT_REF).toBeUndefined();
  });

  test("a reload denied by the allowlist still learns secret names (#650)", async () => {
    mock.restore();
    mock = installNoDockerSpawnMock({ stdout: "ran\n" });
    const { cwd, configPath } = config(["run_command"], "OTHER_REF", false, false);
    const raw = readFileSync(configPath, "utf8");
    const shell = createShellRunner({
      configPath, cwd,
      env: { ...process.env, ACME_VAULT_REF: "s3cr3t-value" },
      approveTool: () => true,
    });
    expect((await shell.run("echo ok")).isError).toBe(false);
    const deniedConfig = JSON.parse(raw.replace('"OTHER_REF"', '"ACME_VAULT_REF"')) as { agent: { tools: string[] } };
    deniedConfig.agent.tools = [];
    writeFileSync(configPath, JSON.stringify(deniedConfig));
    expect((await shell.run("echo ok")).isError).toBe(true);
    writeFileSync(configPath, raw);
    expect((await shell.run("echo ok")).isError).toBe(false);
    expect(mock.hostEnvs.at(-1)?.ACME_VAULT_REF).toBeUndefined();
  });

  test("a config deny audits the runtime permission mode and its code", async () => {
    mock.restore();
    mock = installNoDockerSpawnMock({ stdout: "ran\n" });
    const { cwd, configPath } = config(["run_command"], "KEY", false, false);
    let mode: "ask" | "bypass" = "ask";
    const shell = createShellRunner({
      configPath, cwd,
      env: process.env,
      permissionMode: () => mode,
      approveTool: () => true,
    });
    expect((await shell.run("echo ok")).isError).toBe(false);
    mode = "bypass";
    writeFileSync(configPath, "{ broken");
    const denied = await shell.run("echo ok");
    expect(denied.isError).toBe(true);
    const events = readFileSync(join(cwd, ".astro/audit.jsonl"), "utf8")
      .trim().split("\n").map((line) => JSON.parse(line) as { tipo: string; payload: Record<string, unknown> });
    expect(events).toContainEqual(expect.objectContaining({
      tipo: "host_shell.decision",
      payload: expect.objectContaining({
        effect: "deny", origin: "config", reason: "config_unreadable",
        permissionMode: "bypass", code: expect.stringMatching(/^config_/),
      }),
    }));
  });

  test("a never-seen config runs on defaults and a seen one denies after deletion", async () => {
    mock.restore();
    mock = installNoDockerSpawnMock({ stdout: "ran\n" });
    const { cwd, configPath } = config(["run_command"], "KEY", false, false);
    const valid = readFileSync(configPath, "utf8");
    unlinkSync(configPath);
    const home = mkdtempSync(join(tmpdir(), "astro-shell-home-"));
    writeFileSync(join(home, "config.json"), JSON.stringify({
      providers: { g: { kind: "openai-compat", baseUrl: "http://127.0.0.1:1/v1", credentialRef: "KEY" } },
      models: [{ provider: "g", id: "m1", tags: ["writing-code"], context: 8192 }],
      agent: { model: "g/m1", tools: ["run_command"] },
    }));
    const shell = createShellRunner({
      configPath, cwd, allowMissingConfig: true, env: { ...process.env, ASTRO_HOME: home },
      approveTool: () => true,
    });
    expect((await shell.run("echo ok")).isError).toBe(false);
    expect((await shell.run("echo ok")).isError).toBe(false);
    writeFileSync(configPath, "{ broken");
    expect((await shell.run("echo ok")).isError).toBe(true);
    unlinkSync(configPath);
    const denied = await shell.run("echo ok");
    expect(denied.isError).toBe(true);
    expect(denied.output).toContain("config_unreadable");
    // A valid file that appears later is picked up without a restart.
    writeFileSync(configPath, valid);
    expect((await shell.run("echo ok")).isError).toBe(false);
  });
});

describe("!cmd in bypass runs free: no prompt, no env var (#714)", () => {
  test("a bypass session runs !cmd without an approver and without ASTRO_HOST_SHELL_CONFIRM_BYPASS", async () => {
    mock.restore();
    mock = installNoDockerSpawnMock({ stdout: "bang-bypass\n" });
    const { cwd, configPath } = config(["run_command"], "KEY", false, false);
    const shell = createShellRunner({
      configPath, cwd, env: process.env,
      permissionMode: () => "bypass",
      // No approveTool on purpose: bypass must not ask at all.
    });
    const result = await shell.run("echo bang-bypass");
    expect(result.isError).toBe(false);
    expect(result.output).toContain("bang-bypass");
    expect(mock.calls.filter((cmd) => cmd[0] !== "docker")).toHaveLength(1);
    const events = readFileSync(join(cwd, ".astro", "audit.jsonl"), "utf8")
      .trim().split("\n").map((line) => JSON.parse(line) as { tipo: string; payload: Record<string, unknown> });
    const decision = events.find((event) => event.tipo === "permission.decision");
    expect(decision?.payload).toMatchObject({ name: "run_command", decision: "allow", mode: "bypass" });
    expect(JSON.stringify(events)).not.toContain("bang-bypass");
  });

  test("the same runner in ask still prompts per command without an approver it denies (fail-closed)", async () => {
    mock.restore();
    mock = installNoDockerSpawnMock({ stdout: "bang-ask\n" });
    const { cwd, configPath } = config(["run_command"], "KEY", false, false);
    const shell = createShellRunner({
      configPath, cwd, env: process.env,
      permissionMode: () => "ask",
    });
    const result = await shell.run("echo bang-ask");
    expect(result.isError).toBe(true);
    expect(mock.calls).toHaveLength(0);
  });
});
