import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { profileStoreFromConfig } from "../src/providers/profiles";
import { statusLine } from "../src/chat/repl";
import type { TurnResult } from "../src/chat/agent-session";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function projectConfig(cwd: string): string {
  const path = join(cwd, "astro.config.json");
  writeFileSync(path, JSON.stringify({
    providers: {
      p: { kind: "openai-compat", baseUrl: "http://127.0.0.1:1/v1", credentialRef: "KEY" },
      q: { kind: "openai-compat", baseUrl: "http://127.0.0.1:2/v1", credentialRef: "KEY" },
    },
    models: [
      { provider: "p", id: "m1", tags: ["writing-code"], context: 8192 },
      { provider: "q", id: "m2", tags: ["writing-code"], context: 8192 },
    ],
    agent: { model: "p/m1", maxSteps: 2, tools: ["read_file"] },
    paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
  }));
  return path;
}

async function chat(cwd: string, cfg: string, home: string, stdin: string, extraEnv: Record<string, string> = {}) {
  const baseEnv: Record<string, string | undefined> = { ...process.env };
  for (const key of [
    "ASTRO_PROVIDER", "ASTRO_MODEL", "ASTRO_BASE_URL",
    "OPENAI_API_KEY", "OPENAI_MODEL", "OPENAI_BASE_URL",
    "NVIDIA_API_KEY", "NVIDIA_MODEL", "NVIDIA_BASE_URL",
    "OPENROUTER_API_KEY", "OPENROUTER_MODEL", "OPENROUTER_BASE_URL",
  ]) {
    delete baseEnv[key];
  }
  const proc = Bun.spawn(["bun", "src/cli.ts", "chat", "--cwd", cwd, "--config", cfg], {
    cwd: root,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...baseEnv, ASTRO_HOME: home, ...extraEnv } as Record<string, string>,
  });
  proc.stdin.write(stdin);
  proc.stdin.end();
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { exit: await proc.exited, stdout, stderr };
}

test("/provider add grava, ativa e aparece na lista", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "astro-provider-repl-"));
  const home = mkdtempSync(join(tmpdir(), "astro-provider-repl-home-"));
  const cfg = projectConfig(cwd);
  const add = await chat(
    cwd, cfg, home,
    "/provider add\ncustom\nLocal\nhttp://localhost:11434/v1\nllama3.1\n\nS\nS\n/exit\n",
  );
  expect(add.exit).toBe(0);
  expect(add.stdout).toContain("salvo: local");
  expect(add.stdout).toContain("provider ativo: local");
  const store = profileStoreFromConfig(join(home, "config.json")); // #492: camada global
  expect(store.profiles.map((item) => item.id)).toEqual(["local"]);
  expect(store.activeProfileId).toBe("local");
  expect(existsSync(join(home, "providers.json"))).toBe(false); // legado nunca é escrito

  const list = await chat(cwd, cfg, home, "/provider\n/exit\n");
  expect(list.exit).toBe(0);
  // O rótulo de exibição gravado no config.json sobrevive à recarga (#492).
  expect(list.stdout).toContain("Local (local)");
});

test("/provider remove de perfil global remove do config.json e não escreve o legado (#492)", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "astro-provider-rm-"));
  const home = mkdtempSync(join(tmpdir(), "astro-provider-rm-home-"));
  const cfg = projectConfig(cwd);
  await chat(cwd, cfg, home, "/provider add\ncustom\nLocal\nhttp://localhost:1/v1\nm1\n\nS\nn\n/exit\n");
  expect(existsSync(join(home, "config.json"))).toBe(true);
  const removed = await chat(cwd, cfg, home, "/provider remove local\n/exit\n");
  expect(removed.exit).toBe(0);
  expect(removed.stdout).toContain("removido: local");
  expect(profileStoreFromConfig(join(home, "config.json")).profiles).toEqual([]);
  expect(existsSync(join(home, "providers.json"))).toBe(false);
});

test("/provider <nome> troca para provider do projeto sem persistir", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "astro-provider-switch-"));
  const home = mkdtempSync(join(tmpdir(), "astro-provider-switch-home-"));
  const cfg = projectConfig(cwd);
  const result = await chat(cwd, cfg, home, "/provider q\n/exit\n");
  expect(result.exit).toBe(0);
  expect(result.stdout).toContain("provider: q/m2");
  expect(result.stdout).toContain("definido no projeto; não persistido");
});

test("ativar um add em projeto com agent.profile avisa e não derruba o REPL", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "astro-provider-pool-"));
  const home = mkdtempSync(join(tmpdir(), "astro-provider-pool-home-"));
  const cfg = join(cwd, "astro.config.json");
  writeFileSync(cfg, JSON.stringify({
    providers: { p: { kind: "openai-compat", baseUrl: "http://127.0.0.1:1/v1", credentialRef: "KEY" } },
    models: [{ provider: "p", id: "m1", tags: ["writing-code"], context: 8192 }],
    modelPool: { fast: { model: "p/m1" } },
    agent: { profile: "fast", maxSteps: 2, tools: ["read_file"] },
    paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
  }));
  const result = await chat(
    cwd, cfg, home,
    "/provider add\ncustom\nLocal\nhttp://localhost:1/v1\nm1\n\nS\nS\n/exit\n",
  );
  expect(result.exit).toBe(0);
  expect(result.stdout).toContain("salvo: local");
  expect(result.stdout).toContain("agent.profile takes precedence");
  expect(profileStoreFromConfig(join(home, "config.json")).profiles.map((item) => item.id)).toEqual(["local"]);
});

test("add sem ativar não troca o modelo da sessão", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "astro-provider-model-"));
  const home = mkdtempSync(join(tmpdir(), "astro-provider-model-home-"));
  const cfg = projectConfig(cwd);
  const result = await chat(
    cwd, cfg, home,
    "/model q/m2\n/provider add\ncustom\nLocal\nhttp://localhost:1/v1\nm1\n\nS\nn\n/details\n/exit\n",
  );
  expect(result.exit).toBe(0);
  expect(result.stdout).toContain("modelo q/m2");
});

test("/provider remove de provider do projeto é recusado", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "astro-provider-guard-"));
  const home = mkdtempSync(join(tmpdir(), "astro-provider-guard-home-"));
  const cfg = projectConfig(cwd);
  const result = await chat(cwd, cfg, home, "/provider remove p\n/exit\n");
  expect(result.exit).toBe(0);
  expect(result.stdout).toContain("astro.config.json");
});

test("/provider add é recusado com --no-global-config e não grava arquivo", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "astro-provider-noglobal-"));
  const home = mkdtempSync(join(tmpdir(), "astro-provider-noglobal-home-"));
  const cfg = projectConfig(cwd);

  const result = await chat(
    cwd, cfg, home,
    "/provider add\ncustom\nLocal\nhttp://localhost:1/v1\nm1\n\nS\nn\n/exit\n",
    { ASTRO_NO_GLOBAL_CONFIG: "1" },
  );

  expect(result.exit).toBe(0);
  expect(result.stdout).toContain("the global layer is off");
  expect(result.stdout).not.toContain("salvo: local");
  expect(existsSync(join(home, "providers.json"))).toBe(false);

  const list = await chat(cwd, cfg, home, "/provider\n/exit\n", { ASTRO_NO_GLOBAL_CONFIG: "1" });
  expect(list.stdout).not.toContain("local (local)");
});

const addLocal = (cwd: string, cfg: string, home: string) =>
  chat(cwd, cfg, home, "/provider add\ncustom\nLocal\nhttp://localhost:1/v1\nm1\n\nS\nn\n/exit\n");

const auditTipos = (cwd: string) =>
  readFileSync(join(cwd, ".astro", "audit.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => (JSON.parse(line) as { tipo: string }).tipo);

test("/provider remove pede confirmação: n recusa sem remover e audita provider.remove.denied (#668)", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "astro-provider-rmc-"));
  const home = mkdtempSync(join(tmpdir(), "astro-provider-rmc-home-"));
  const cfg = projectConfig(cwd);
  await addLocal(cwd, cfg, home);
  const denied = await chat(cwd, cfg, home, "/provider remove local\nn\n/exit\n");
  expect(denied.exit).toBe(0);
  expect(denied.stdout).not.toContain("removido: local"); // RED on HEAD: removal is unguarded, no confirmation
  expect(profileStoreFromConfig(join(home, "config.json")).profiles.map((item) => item.id)).toContain("local");
  const tipos = auditTipos(cwd);
  expect(tipos).toContain("provider.remove.denied"); // RED on HEAD: no denial audit
  expect(tipos).not.toContain("provider.remove.requested");
});

test("/provider remove confirmado remove e audita requested -> completed em ordem (#668)", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "astro-provider-rmok-"));
  const home = mkdtempSync(join(tmpdir(), "astro-provider-rmok-home-"));
  const cfg = projectConfig(cwd);
  await addLocal(cwd, cfg, home);
  const ok = await chat(cwd, cfg, home, "/provider remove local\ns\n/exit\n");
  expect(ok.exit).toBe(0);
  expect(ok.stdout).toContain("removido: local");
  expect(profileStoreFromConfig(join(home, "config.json")).profiles).toEqual([]);
  const kinds = auditTipos(cwd).filter((tipo) => tipo.startsWith("provider.remove"));
  expect(kinds).toEqual(["provider.remove.requested", "provider.remove.completed"]); // RED on HEAD: no removal audit
});

test("/provider remove com bloqueio de referência recusa e audita a recusa sem remover (#668)", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "astro-provider-rmblock-"));
  const home = mkdtempSync(join(tmpdir(), "astro-provider-rmblock-home-"));
  const cfg = join(cwd, "astro.config.json");
  writeFileSync(cfg, JSON.stringify({
    providers: { p: { kind: "openai-compat", baseUrl: "http://127.0.0.1:1/v1", credentialRef: "KEY" } },
    models: [{ provider: "p", id: "m1", tags: ["writing-code"], context: 8192 }],
    agent: { model: "g/m9", maxSteps: 2, tools: ["read_file"] }, // referencia o provider global do store
    paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
  }));
  writeFileSync(join(home, "config.json"), JSON.stringify({
    providers: { g: { kind: "openai-compat", baseUrl: "http://127.0.0.1:3/v1", credentialRef: "GLOBAL_KEY" } },
    models: [{ provider: "g", id: "m9", tags: ["writing-code"], context: 8192 }],
  }));
  const result = await chat(cwd, cfg, home, "/provider remove g\n/exit\n", { GLOBAL_KEY: "x", KEY: "x" });
  expect(result.exit).toBe(0);
  expect(result.stdout).not.toContain("removido: g");
  expect(profileStoreFromConfig(join(home, "config.json")).profiles.map((item) => item.id)).toContain("g");
  expect(auditTipos(cwd)).toContain("provider.remove.denied"); // RED on HEAD: blockers are not preflighted/audited
});

const pl7Turn = (servedModels: string[]): TurnResult => ({
  final: "ok", model: "p/m1", steps: 1, tokensIn: 10, tokensOut: 5, costUsd: null,
  totalTokensIn: 10, totalTokensOut: 5, totalCostUsd: null,
  contextTokens: 15, contextLimit: 100, contextRatio: 0.15, warning: false, trimmed: false,
  servedModels, // PL-7: required on TurnResult (RED until it lands)
});

test("statusLine mostra requested + served: curto com 1 identidade, ordenado com várias, canary suprimido (PL-7)", () => {
  const canary = randomBytes(20).toString("hex"); // runtime-built opaque canary
  const one = statusLine(pl7Turn(["q/b1"]));
  expect(one).toContain("[p/m1]"); // requested model preserved
  expect(one).toContain("q/b1"); // RED on HEAD: no served rendering
  const many = statusLine(pl7Turn(["q/b1", "r/c1"]));
  expect(many).toContain("[p/m1]");
  expect(many).toContain("q/b1");
  expect(many).toContain("r/c1");
  expect(many.indexOf("q/b1")).toBeLessThan(many.indexOf("r/c1"));
  const dirty = statusLine(pl7Turn([`x-${canary}`, "q/b1"]));
  expect(dirty).toContain("q/b1");
  expect(dirty).not.toContain(canary); // unsafe identity suppressed, never copied
});
