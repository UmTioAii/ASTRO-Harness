import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadGlobalProfileStore, loadProfileStore, saveProfileStore } from "../src/providers/profiles";
import { formatVaultImport, importVaultCredential } from "../src/providers/vault-import";
import { Vault, type VaultBackend } from "../src/vault";

// Sentinelas construídos em runtime para não disparar o gate de segredos.
const SENTINEL = ["sentinel", "-", "xyz"].join("");
const fake: VaultBackend = {
  scheme: "dpapi",
  protect: (s) => Buffer.from(s, "utf8").toString("base64"),
  unprotect: (b) => Buffer.from(b, "base64").toString("utf8"),
};

const projectConfig = (credentialRef = "KEY") => ({
  providers: { p: { kind: "openai-compat", baseUrl: "https://p.example/v1", credentialRef } },
  models: [{ provider: "p", id: "m1", tags: ["writing-code"], context: 8192 }],
  agent: { model: "p/m1", maxSteps: 2, tools: [] as string[] },
  paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
});
// A referência do store é diferente da do projeto: a camada global reserva a
// referência de credencial (ADR-0029) e o projeto não pode reusá-la.
const profile = (id: string, credentialRef = "GLOBAL_KEY") => ({
  id,
  name: id.toUpperCase(),
  kind: "openai-compat",
  baseUrl: "https://g.example/v1",
  credentialRef,
  models: [{ id: "m1", tags: ["writing-code"], context: 8192 }],
});

function setup(opts: { project?: boolean; store?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "astro-vault-import-"));
  const configPath = join(dir, "astro.config.json");
  const storePath = join(dir, "providers.json");
  if (opts.project !== false) writeFileSync(configPath, JSON.stringify(projectConfig()));
  if (opts.store === true) saveProfileStore({ version: 1, profiles: [profile("g")] }, storePath);
  return {
    dir,
    configPath,
    storePath,
    env: { ASTRO_HOME: dir, KEY: SENTINEL, GLOBAL_KEY: SENTINEL },
    vault: new Vault(join(dir, "vault.json"), fake),
  };
}

describe("vault-import dry-run (#311 B.3)", () => {
  test("planeja sem tocar em config, store ou cofre", () => {
    const s = setup();
    const before = readFileSync(s.configPath, "utf8");
    const result = importVaultCredential({ provider: "p", env: s.env, configPath: s.configPath, vault: s.vault });
    expect(result).toMatchObject({ status: "planned", provider: "p", envName: "KEY", source: "project" });
    expect(readFileSync(s.configPath, "utf8")).toBe(before);
    expect(existsSync(s.vault.path)).toBe(false);
    expect(formatVaultImport(result)).toContain("--apply");
  });
});

describe("vault-import apply (#311 B.3)", () => {
  test("migra provider do projeto e grava só a referência", () => {
    const s = setup();
    const result = importVaultCredential({
      provider: "p", env: s.env, configPath: s.configPath, vault: s.vault, apply: true, platform: "win32",
    });
    expect(result.status).toBe("imported");
    const ref = result.vaultRef!;
    expect(ref).toMatch(/^vault:cred-/);
    const raw = JSON.parse(readFileSync(s.configPath, "utf8")) as { providers: { p: { credentialRef: string } } };
    expect(raw.providers.p.credentialRef).toBe(ref);
    expect(readFileSync(s.configPath, "utf8")).not.toContain(SENTINEL);
    expect(s.vault.read(ref.slice("vault:".length))?.value).toBe(SENTINEL);
    expect(formatVaultImport(result)).toContain(ref);
    expect(JSON.stringify(result)).not.toContain(SENTINEL);
    expect(formatVaultImport(result)).not.toContain(SENTINEL);
  });

  test("migra perfil global e mantém a config do projeto intacta", () => {
    const s = setup({ store: true });
    const configBefore = readFileSync(s.configPath, "utf8");
    const result = importVaultCredential({
      provider: "g", env: s.env, configPath: s.configPath, storePath: s.storePath, vault: s.vault, apply: true, platform: "win32",
    });
    expect(result.source).toBe("global");
    const store = loadProfileStore(s.storePath);
    expect(store.profiles[0]!.credentialRef).toBe(result.vaultRef);
    expect(readFileSync(s.storePath, "utf8")).not.toContain(SENTINEL);
    expect(readFileSync(s.configPath, "utf8")).toBe(configBefore);
  });

  // symlink de arquivo exige privilégio no Windows; a recusa é coberta no POSIX.
  test.skipIf(process.platform === "win32")("falha de escrita no config.json desfaz a credencial nova e reativa a anterior (#491)", () => {
    const home = mkdtempSync(join(tmpdir(), "astro-vault-import-rollback-"));
    const realConfig = join(home, "real-config.json");
    writeFileSync(realConfig, JSON.stringify({
      providers: { g: { kind: "openai-compat", baseUrl: "https://g.example/v1", credentialRef: "GLOBAL_KEY" } },
      models: [{ provider: "g", id: "m1", tags: ["writing-code"], context: 8192 }],
    }));
    symlinkSync(realConfig, join(home, "config.json")); // writeConfigFileAtomic recusa symlink
    const env = { ASTRO_HOME: home, GLOBAL_KEY: SENTINEL };
    const vault = new Vault(join(home, "vault.json"), fake);
    const previous = vault.create({ providerId: "g", label: "old", secret: SENTINEL });
    const before = readFileSync(realConfig, "utf8");
    expect(() => importVaultCredential({
      provider: "g", env, configPath: join(home, "astro.config.json"), vault, apply: true, platform: "win32",
    })).toThrow(/config\.json/);
    expect(readFileSync(realConfig, "utf8")).toBe(before); // alvo intocado
    const left = vault.list();
    expect(left.map((item) => item.id)).toEqual([previous.id]); // credencial nova removida
    expect(left[0]!.active).toBe(true); // anterior reativada
    expect(existsSync(join(home, "providers.json"))).toBe(false);
  });

  test("pós-migração atualiza config.json, ignora o legado corrompido e preserva outras chaves (#491)", () => {
    const home = mkdtempSync(join(tmpdir(), "astro-vault-import-migrated-"));
    writeFileSync(join(home, "config.json"), JSON.stringify({
      permissions: { mode: "ask" },
      providers: { g: { kind: "openai-compat", baseUrl: "https://g.example/v1", credentialRef: "GLOBAL_KEY", timeoutMs: 5000 } },
      models: [{ provider: "g", id: "m1", tags: ["writing-code"], context: 8192 }],
    }));
    writeFileSync(join(home, "providers.json"), JSON.stringify({ version: 1, profiles: [profile("g")] }));
    loadGlobalProfileStore({ ASTRO_HOME: home });
    writeFileSync(join(home, "providers.json"), "corrompido");
    const env = { ASTRO_HOME: home, GLOBAL_KEY: SENTINEL };
    const vault = new Vault(join(home, "vault.json"), fake);
    const result = importVaultCredential({
      provider: "g", env, configPath: join(home, "astro.config.json"), vault, apply: true, platform: "win32",
    });
    expect(result.status).toBe("imported");
    const raw = JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as {
      permissions: unknown;
      providers: { g: { credentialRef: string; timeoutMs: number } };
      models: unknown[];
    };
    expect(raw.providers.g.credentialRef).toBe(result.vaultRef!);
    expect(raw.providers.g.timeoutMs).toBe(5000); // campo extra preservado
    expect(raw.permissions).toEqual({ mode: "ask" }); // chave alheia intacta
    expect(raw.models).toHaveLength(1);
    expect(readFileSync(join(home, "config.json"), "utf8")).not.toContain(SENTINEL);
    expect(readFileSync(join(home, "providers.json"), "utf8")).toBe("corrompido"); // legado não é escrito
  });
});

describe("vault-import recusas (#311 B.3)", () => {
  test("env ausente falha sem criar cofre", () => {
    const s = setup();
    expect(() => importVaultCredential({
      provider: "p", env: { ASTRO_HOME: s.dir }, configPath: s.configPath, vault: s.vault, apply: true,
    })).toThrow(/set KEY in the environment/);
    expect(existsSync(s.vault.path)).toBe(false);
  });

  test("provider já migrado é recusado", () => {
    const s = setup();
    importVaultCredential({
      provider: "p", env: s.env, configPath: s.configPath, vault: s.vault, apply: true, platform: "win32",
    });
    expect(() => importVaultCredential({
      provider: "p", env: s.env, configPath: s.configPath, vault: s.vault, apply: true, platform: "win32",
    })).toThrow(/already uses the vault/);
  });

  test("modo plain exige --allow-plain e avisa depois", () => {
    const s = setup();
    expect(() => importVaultCredential({
      provider: "p", env: s.env, configPath: s.configPath, vault: s.vault, apply: true, platform: "linux",
    })).toThrow(/--allow-plain/);
    const result = importVaultCredential({
      provider: "p", env: s.env, configPath: s.configPath, vault: s.vault, apply: true, platform: "linux", allowPlain: true,
    });
    expect(result.warning).toContain("plain");
    expect(formatVaultImport(result)).toContain("warning:");
  });

  test("perfil de ambiente é efêmero e não migra", () => {
    const dir = mkdtempSync(join(tmpdir(), "astro-vault-import-env-"));
    const env = { ASTRO_HOME: dir, OPENAI_API_KEY: SENTINEL, OPENAI_MODEL: "m1" };
    expect(() => importVaultCredential({
      provider: "openai", env, configPath: join(dir, "astro.config.json"),
      vault: new Vault(join(dir, "vault.json"), fake), apply: true,
    })).toThrow(/ephemeral/);
  });

  test("ref que não é nome de env não é ecoada (I-03)", () => {
    const dir = mkdtempSync(join(tmpdir(), "astro-vault-import-ref-"));
    const configPath = join(dir, "astro.config.json");
    writeFileSync(configPath, JSON.stringify(projectConfig(SENTINEL)));
    let message = "";
    try {
      importVaultCredential({
        provider: "p", env: { ASTRO_HOME: dir }, configPath,
        vault: new Vault(join(dir, "vault.json"), fake), apply: true, platform: "win32",
      });
    } catch (error) { message = String(error); }
    // The refusal is owned by src/core/config.ts (its own translation block);
    // accept both languages so this file stays green across the two PRs.
    // The refusal is owned by src/core/config.ts (its own translation block):
    // accept both spellings so this file stays green across the two PRs.
    expect(message).toMatch(/não é um nome de variável de ambiente|is not an environment variable name|is neither an environment variable name/);
    expect(message).not.toContain(SENTINEL);
  });

  test("kind que não lê o cofre é recusado", () => {
    const dir = mkdtempSync(join(tmpdir(), "astro-vault-import-codex-"));
    const configPath = join(dir, "astro.config.json");
    writeFileSync(configPath, JSON.stringify({
      providers: { c: { kind: "codex-oauth", credentialsPath: "~/.codex/auth.json" } },
      models: [{ provider: "c", id: "m1", tags: ["writing-code"], context: 8192 }],
      agent: { model: "c/m1", maxSteps: 2, tools: [] },
      paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
    }));
    expect(() => importVaultCredential({
      provider: "c", env: { ASTRO_HOME: dir }, configPath,
      vault: new Vault(join(dir, "vault.json"), fake), apply: true, platform: "win32",
    })).toThrow(/does not read the vault/);
  });
});
