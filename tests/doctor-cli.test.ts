import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const entry = join(root, "src", "cli.ts");
const SENTINEL = "sentinel-doctor-value";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function sandbox(): string {
  const dir = mkdtempSync(join(tmpdir(), "astro-doctor-cli-"));
  dirs.push(dir);
  return dir;
}

function configWithCredential(): string {
  return JSON.stringify({
    providers: {
      proj: { kind: "openai-compat", baseUrl: "https://proj.example/v1", credentialRef: "SENTINEL_KEY" },
    },
    models: [{ provider: "proj", id: "p1", tags: ["writing-code"], context: 8192 }],
    agent: { model: "proj/p1", maxSteps: 2, tools: ["read_file"] },
    paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
  });
}

async function run(args: string[], cwd: string, env: Record<string, string> = {}) {
  const proc = Bun.spawn([process.execPath, entry, ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, SENTINEL_KEY: SENTINEL, ...env },
  });
  const out = await new Response(proc.stdout).text();
  const err = await new Response(proc.stderr).text();
  return { out, err, code: await proc.exited };
}

describe("astro doctor CLI (#61)", () => {
  test("--help anuncia o comando doctor", async () => {
    const { out, code } = await run(["--help"], root);
    expect(code).toBe(0);
    expect(out).toContain("astro doctor [--json] [--fix]");
  });

  test("--json emite payload estável, sem valor de credencial", async () => {
    const dir = sandbox();
    const home = join(sandbox(), "home");
    writeFileSync(join(dir, "astro.config.json"), configWithCredential(), "utf8");
    const { out, code } = await run(["doctor", "--json"], dir, { ASTRO_HOME: home });
    expect(code).toBe(0);
    const parsed = JSON.parse(out) as {
      schema: string;
      checks: Array<{ level: string; label: string; detail?: string }>;
      summary: { ok: number; warn: number; fail: number };
      fixes?: unknown;
    };
    expect(parsed.schema).toBe("doctor/v1");
    expect(Object.keys(parsed).sort()).toEqual(["checks", "schema", "summary"]);
    expect(Array.isArray(parsed.checks)).toBe(true);
    for (const check of parsed.checks) {
      expect(["ok", "warn", "fail"]).toContain(check.level);
      expect(check.label.length).toBeGreaterThan(0);
    }
    expect(parsed.summary.ok + parsed.summary.warn + parsed.summary.fail).toBe(parsed.checks.length);
    expect(parsed.checks.some((check) => check.label === "astro home" && check.level === "warn")).toBe(true);
    expect(out).toContain("SENTINEL_KEY");
    expect(out).not.toContain(SENTINEL);
    expect(parsed.fixes).toBeUndefined();
  });

  test("--help anuncia --online", async () => {
    const { out, code } = await run(["--help"], root);
    expect(code).toBe(0);
    expect(out).toContain("astro doctor [--json] [--fix] [--online]");
  });

  test("--online sem credencial agrega degraded como error e exit 1, sem rede", async () => {
    const dir = sandbox();
    writeFileSync(join(dir, "astro.config.json"), JSON.stringify({
      providers: {
        proj: { kind: "openai-compat", baseUrl: "https://proj.example/v1", credentialRef: "ASTRO_DOCTOR_MISSING_KEY_61" },
      },
      models: [{ provider: "proj", id: "p1", tags: ["writing-code"], context: 8192 }],
      agent: { model: "proj/p1", maxSteps: 2, tools: ["read_file"] },
      paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
    }), "utf8");

    const { out, code } = await run(["doctor", "--json", "--online"], dir, { ASTRO_HOME: join(sandbox(), "home") });
    expect(code).toBe(1);
    const parsed = JSON.parse(out) as {
      checks: Array<{ name: string; status: string; message: string; level: string }>;
    };
    const provider = parsed.checks.find((check) => check.name === "provider:proj");
    expect(provider?.status).toBe("error");
    expect(provider?.level).toBe("fail");
    expect(provider?.message).toContain("ASTRO_DOCTOR_MISSING_KEY_61");
    expect(parsed.checks.find((check) => check.name === "online")?.status).toBe("error");
  });

  test("saída humana lista checks e resumo", async () => {
    const dir = sandbox();
    const { out, code } = await run(["doctor"], dir, { ASTRO_HOME: join(sandbox(), "home") });
    expect(code).toBe(0);
    expect(out).toContain("[ok] bun");
    expect(out).toContain("Summary:");
    expect(out.trimStart().startsWith("{")).toBe(false);
  });

  test("--fix cria ASTRO_HOME, é idempotente e nunca cria a raiz de artefatos", async () => {
    const dir = sandbox();
    const state = sandbox();
    const home = join(state, "nested", "home");
    const artifacts = join(state, "artifacts-untouched");
    const env = { ASTRO_HOME: home, ASTRO_ARTIFACT_ROOT: artifacts };

    const first = await run(["doctor", "--json", "--fix"], dir, env);
    expect(first.code).toBe(0);
    const firstJson = JSON.parse(first.out) as { fixes: { applied: string[]; errors: string[] } };
    expect(firstJson.fixes.applied).toHaveLength(1);
    expect(firstJson.fixes.errors).toEqual([]);
    expect(existsSync(home)).toBe(true);
    expect(existsSync(join(home, "attachments"))).toBe(false);
    expect(existsSync(artifacts)).toBe(false);

    const second = await run(["doctor", "--json", "--fix"], dir, env);
    expect(second.code).toBe(0);
    const secondJson = JSON.parse(second.out) as { fixes: { applied: string[]; errors: string[] } };
    expect(secondJson.fixes.applied).toEqual([]);
    expect(secondJson.fixes.errors).toEqual([]);
  });

  test("--fix recusa ASTRO_HOME relativo e não cria o diretório no cwd", async () => {
    const dir = sandbox();
    const { out, code } = await run(["doctor", "--json", "--fix"], dir, { ASTRO_HOME: ".astro" });
    expect(code).toBe(1);
    const parsed = JSON.parse(out) as {
      checks: Array<{ label: string; level: string; detail?: string }>;
      fixes: { applied: string[]; errors: string[] };
    };
    expect(parsed.fixes.applied).toEqual([]);
    expect(parsed.fixes.errors.length).toBeGreaterThan(0);
    expect(existsSync(join(dir, ".astro"))).toBe(false);
    const home = parsed.checks.find((check) => check.label === "astro home");
    expect(home?.level).toBe("fail");
    expect(home?.detail).toContain("absolute");
  });

  test("--fix recusa ASTRO_HOME com .. e não cria o destino fora do cwd", async () => {
    const dir = sandbox();
    const escapeName = `astro-doctor-escape-${process.pid}-${Date.now()}`;
    const escape = join(dir, "..", escapeName);
    dirs.push(escape);
    const { out, code } = await run(["doctor", "--json", "--fix"], dir, {
      ASTRO_HOME: join("..", escapeName),
    });
    expect(code).toBe(1);
    const parsed = JSON.parse(out) as { fixes: { applied: string[]; errors: string[] } };
    expect(parsed.fixes.applied).toEqual([]);
    expect(parsed.fixes.errors.length).toBeGreaterThan(0);
    expect(existsSync(escape)).toBe(false);
  });

  test("--fix aceita ASTRO_HOME absoluto dentro do cwd, uma vez e idempotente", async () => {
    const dir = sandbox();
    const home = join(dir, "home");
    const env = { ASTRO_HOME: home };

    const first = await run(["doctor", "--json", "--fix"], dir, env);
    const firstJson = JSON.parse(first.out) as {
      fixes: { applied: string[]; errors: string[] };
    };
    expect(Object.keys(firstJson).sort()).toEqual(["checks", "fixes", "schema", "summary"]);
    expect(firstJson.fixes.errors).toEqual([]);
    expect(firstJson.fixes.applied).toHaveLength(1);
    expect(existsSync(home)).toBe(true);

    const second = await run(["doctor", "--json", "--fix"], dir, env);
    const secondJson = JSON.parse(second.out) as { fixes: { applied: string[]; errors: string[] } };
    expect(secondJson.fixes.errors).toEqual([]);
    expect(secondJson.fixes.applied).toEqual([]);
  });

  test("--fix falha fechado quando ASTRO_HOME é arquivo, sem vazar o caminho-sentinela", async () => {
    const dir = sandbox();
    const secretPath = ["sk", "-", "live", "-", "SECRET", "123456789"].join("");
    const home = join(sandbox(), secretPath);
    writeFileSync(home, "x", "utf8");
    const { out, code } = await run(["doctor", "--json", "--fix"], dir, { ASTRO_HOME: home });
    expect(code).toBe(1);
    const parsed = JSON.parse(out) as { fixes: { applied: string[]; errors: string[] } };
    expect(parsed.fixes.applied).toEqual([]);
    expect(parsed.fixes.errors.length).toBeGreaterThan(0);
    expect(out).not.toContain(secretPath);
  });

  test("--json redige caminho com padrão de segredo", async () => {
    const dir = sandbox();
    const secretPath = ["sk", "-", "live", "-", "SECRET", "123456789"].join("");
    const home = join(sandbox(), secretPath);
    const { out, code } = await run(["doctor", "--json"], dir, { ASTRO_HOME: home });
    expect(code).toBe(0);
    expect(out).toContain("[REDACTED]");
    expect(out).not.toContain(secretPath);
  });

  test("leitura aceita ASTRO_HOME em link simbólico sem exit 1", async () => {
    const dir = sandbox();
    const real = join(sandbox(), "real-home");
    mkdirSync(real, { recursive: true });
    const link = join(sandbox(), "linked-home");
    symlinkSync(real, link, process.platform === "win32" ? "junction" : "dir");

    const { out, code } = await run(["doctor", "--json"], dir, { ASTRO_HOME: link });
    expect(code).toBe(0);
    const parsed = JSON.parse(out) as { checks: Array<{ label: string; level: string }> };
    expect(parsed.checks.find((check) => check.label === "astro home")?.level).toBe("ok");
  });

  test("exit 1 quando a config global é malformada", async () => {
    const dir = sandbox();
    const home = sandbox();
    writeFileSync(join(dir, "astro.config.json"), configWithCredential(), "utf8");
    writeFileSync(join(home, "config.json"), "{not json", "utf8");

    const { out, code } = await run(["doctor", "--json"], dir, { ASTRO_HOME: home });
    expect(code).toBe(1);
    const parsed = JSON.parse(out) as { checks: Array<{ label: string; level: string }> };
    expect(parsed.checks.find((check) => check.label === "global config")?.level).toBe("fail");
    expect(out).not.toContain(SENTINEL);
  });

  test("flag desconhecida falha com erro de uso", async () => {
    const dir = sandbox();
    const { err, code } = await run(["doctor", "--nope"], dir, { ASTRO_HOME: join(dir, "home") });
    expect(code).toBe(1);
    expect(err).toContain("unknown option");
  });

  test("--artifact-root inválido vence a env válida e aparece no check anexos", async () => {
    const cwd = sandbox();
    const home = join(sandbox(), "home");
    mkdirSync(join(home, "attachments"), { recursive: true, mode: 0o700 });
    const invalid = join(cwd, "inside-artifacts");
    mkdirSync(invalid);
    const { out, code } = await run(["doctor", "--json", "--artifact-root", invalid], cwd, { ASTRO_HOME: home });
    const parsed = JSON.parse(out) as { checks: Array<{ label: string; level: string; detail?: string }> };
    const check = parsed.checks.find((item) => item.label === "attachments");
    expect(check?.level).toBe("fail");
    expect(check?.detail).toContain(realpathSync.native(invalid));
    expect(code).toBe(1);
  });

  // PL-6 (#668): stable check id `provider.references`; canaries suppressed by safeReferenceDisplay.
  const OPAQUE_REF = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4";
  const CONTROL_REF = `ghost${String.fromCharCode(7)}ctl`;

  function staleProjectConfig(): string {
    return JSON.stringify({
      providers: { proj: { kind: "openai-compat", baseUrl: "https://proj.example/v1", credentialRef: "SENTINEL_KEY" } },
      models: [{ provider: "proj", id: "p1", tags: ["writing-code"], context: 8192 }],
      agent: { model: "proj/ghost", maxSteps: 2, tools: ["read_file"] },
      paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
    });
  }

  function staleGlobalConfig(): string {
    return JSON.stringify({
      providers: { glob: { kind: "openai-compat", baseUrl: "https://global.example/v1", credentialRef: "SENTINEL_GLOBAL_KEY" } },
      models: [{ provider: "glob", id: "gm", tags: ["writing-code"], context: 8192 }],
      agent: { model: "glob/ghost" },
      modelPool: { spare: { model: OPAQUE_REF, fallback: [CONTROL_REF] } },
    });
  }

  function validProjectConfig(): string {
    return JSON.stringify({
      providers: { proj: { kind: "openai-compat", baseUrl: "https://proj.example/v1", credentialRef: "SENTINEL_KEY" } },
      models: [{ provider: "proj", id: "p1", tags: ["writing-code"], context: 8192 }],
      agent: { model: "proj/p1", maxSteps: 2, tools: ["read_file"] },
      paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
    });
  }

  test("--json reports executable stale refs as provider.references error with exit 1", async () => {
    const dir = sandbox();
    const home = sandbox();
    writeFileSync(join(dir, "astro.config.json"), staleProjectConfig(), "utf8");
    writeFileSync(join(home, "config.json"), staleGlobalConfig(), "utf8");
    const { out, code } = await run(["doctor", "--json"], dir, { ASTRO_HOME: home, SENTINEL_GLOBAL_KEY: SENTINEL });
    expect(code).toBe(1);
    const parsed = JSON.parse(out) as {
      schema: string;
      checks: Array<{ name: string; status: string; level: string; message: string }>;
    };
    expect(parsed.schema).toBe("doctor/v1");
    const check = parsed.checks.find((item) => item.name === "provider.references");
    expect(check?.status).toBe("error");
    expect(check?.level).toBe("fail");
    expect(check?.message).toContain("proj/ghost"); // executable, project layer
    expect(check?.message).toContain("glob/ghost"); // inert, readable global layer
    // Existing offline checks are unchanged and no online check runs without --online.
    const names = parsed.checks.map((item) => item.name);
    for (const name of ["bun", "node", "dependencies", "dist", "config", "astroHome", "attachments"]) {
      expect(names).toContain(name);
    }
    expect(names).not.toContain("online");
    // Exact canaries (env value, opaque hex, control char) never reach the JSON payload.
    expect(out).not.toContain(SENTINEL);
    expect(out).not.toContain(OPAQUE_REF);
    expect(out).not.toContain(CONTROL_REF);
  });

  test("text output keeps safe ids and hides exact canaries", async () => {
    const dir = sandbox();
    const home = sandbox();
    writeFileSync(join(dir, "astro.config.json"), staleProjectConfig(), "utf8");
    writeFileSync(join(home, "config.json"), staleGlobalConfig(), "utf8");
    const { out, code } = await run(["doctor"], dir, { ASTRO_HOME: home, SENTINEL_GLOBAL_KEY: SENTINEL });
    expect(code).toBe(1);
    expect(out).toContain("Summary:");
    expect(out).not.toContain(SENTINEL);
    expect(out).not.toContain(OPAQUE_REF);
    expect(out).not.toContain(CONTROL_REF);
  });

  test("inert stale reference warns without changing the exit code", async () => {
    const dir = sandbox();
    const home = sandbox();
    writeFileSync(join(dir, "astro.config.json"), validProjectConfig(), "utf8");
    writeFileSync(join(home, "config.json"), JSON.stringify({
      providers: { glob: { kind: "openai-compat", baseUrl: "https://global.example/v1", credentialRef: "SENTINEL_GLOBAL_KEY" } },
      models: [{ provider: "glob", id: "gm", tags: ["writing-code"], context: 8192 }],
      agent: { model: "glob/ghost" }, // shadowed by the project agent.model: inert
    }), "utf8");
    const { out, code } = await run(["doctor", "--json"], dir, { ASTRO_HOME: home, SENTINEL_GLOBAL_KEY: SENTINEL });
    expect(code).toBe(0);
    const parsed = JSON.parse(out) as { checks: Array<{ name: string; status: string; level: string; message: string }> };
    const check = parsed.checks.find((item) => item.name === "provider.references");
    expect(check?.status).toBe("warn");
    expect(check?.level).toBe("warn");
    expect(check?.message).toContain("glob/ghost");
    expect(out).not.toContain(SENTINEL);
  });

  test("malformed global layer keeps its error and project stale refs still surface", async () => {
    const dir = sandbox();
    const home = sandbox();
    writeFileSync(join(dir, "astro.config.json"), staleProjectConfig(), "utf8");
    writeFileSync(join(home, "config.json"), "{not json", "utf8");
    const { out, code } = await run(["doctor", "--json"], dir, { ASTRO_HOME: home });
    expect(code).toBe(1);
    const parsed = JSON.parse(out) as { checks: Array<{ name: string; status: string; level: string; message: string }> };
    expect(parsed.checks.find((item) => item.name === "configGlobal")?.status).toBe("error");
    const check = parsed.checks.find((item) => item.name === "provider.references");
    expect(check?.status).toBe("error");
    expect(check?.message).toContain("proj/ghost");
    expect(out).not.toContain(SENTINEL);
  });

  test("--json flags ASTRO_HOST_SHELL_CONFIRM_BYPASS as obsolete when set, without echoing its value (#714)", async () => {
    const dir = sandbox();
    const { out, code } = await run(["doctor", "--json"], dir, {
      ASTRO_HOME: join(sandbox(), "home"),
      ASTRO_HOST_SHELL_CONFIRM_BYPASS: SENTINEL,
    });
    expect(code).toBe(0); // warn only: an obsolete env var does not fail the doctor
    const parsed = JSON.parse(out) as {
      checks: Array<{ name: string; status: string; message: string }>;
    };
    const check = parsed.checks.find((item) => item.name === "env:ASTRO_HOST_SHELL_CONFIRM_BYPASS");
    expect(check?.status).toBe("warn");
    expect(check?.message).toContain("ASTRO_HOST_SHELL_CONFIRM_BYPASS");
    expect(check?.message.toLowerCase()).toContain("obsolete");
    expect(out).not.toContain(SENTINEL); // the value is never echoed (I-03)
  });

  test("human output renders the obsolete env line when the var is set (#714)", async () => {
    const dir = sandbox();
    const { out } = await run(["doctor"], dir, {
      ASTRO_HOME: join(sandbox(), "home"),
      ASTRO_HOST_SHELL_CONFIRM_BYPASS: "1",
    });
    expect(out).toContain("[warn]");
    expect(out).toContain("ASTRO_HOST_SHELL_CONFIRM_BYPASS");
  });

  test("doctor stays silent about ASTRO_HOST_SHELL_CONFIRM_BYPASS when unset (#714)", async () => {
    const dir = sandbox();
    const env = { ASTRO_HOME: join(sandbox(), "home") };
    const json = await run(["doctor", "--json"], dir, env);
    const parsed = JSON.parse(json.out) as { checks: Array<{ name: string }> };
    expect(parsed.checks.some((item) => item.name === "env:ASTRO_HOST_SHELL_CONFIRM_BYPASS")).toBe(false);
    const human = await run(["doctor"], dir, env);
    expect(human.out).not.toContain("ASTRO_HOST_SHELL_CONFIRM_BYPASS");
  });
});
