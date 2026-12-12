import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";

import { join } from "node:path";
import { validateConfig } from "../src/core/config";
import { runHealthCheck } from "../src/health";
import { resolveEffectiveConfig } from "../src/providers/profiles";
import { redactSecrets } from "../src/sanitize-external";
import { loadVault, saveVault, Vault, VAULT_LEGACY_REVISION, type VaultBackend, type VaultStore } from "../src/vault";
import { makeTmpDir } from "./tmp";

// Sentinelas construídos em runtime para não disparar o gate de segredos.
const SENTINEL = ["sentinel", "-", "xyz"].join("");
const FAKE_SK = ["s", "k", "-"].join("") + "live-abcdef12345";

function tmpVault() {
  const dir = makeTmpDir("astro-vault-");
  return { dir, path: join(dir, "vault.json") };
}

// Backend determinístico multiplataforma: cifra reversível (base64), scheme "dpapi".
const fakeBackend: VaultBackend = {
  scheme: "dpapi",
  protect: (s) => Buffer.from(s, "utf8").toString("base64"),
  unprotect: (b) => Buffer.from(b, "base64").toString("utf8"),
};
const plainBackend: VaultBackend = { scheme: "plain", protect: (s) => s, unprotect: (s) => s };

const project = () => validateConfig({
  providers: { p: { kind: "openai-compat", baseUrl: "https://p.example/v1", credentialRef: "KEY" } },
  models: [{ provider: "p", id: "m1", tags: ["writing-code"], context: 8192 }],
  agent: { model: "p/m1", maxSteps: 2, tools: ["read_file"] },
  paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
});
const okFetch = (() => Promise.resolve(new Response("{}", { status: 200 }))) as unknown as typeof fetch;

describe("Vault CRUD + resolve (#311 B.1b)", () => {
  test("create cifra (nada em claro no arquivo), list não expõe secret, resolve devolve valor só em memória", () => {
    const { path } = tmpVault();
    const v = new Vault(path, fakeBackend);
    const created = v.create({ providerId: "openai", label: "pessoal", secret: SENTINEL });
    expect(created.id).toMatch(/^cred-/);
    expect("secret" in created).toBe(false);
    const raw = readFileSync(path, "utf8");
    expect(raw).not.toContain(SENTINEL); // cifrado
    expect(raw).toContain(created.id);
    expect(v.list()).toHaveLength(1);
    expect("secret" in v.list()[0]).toBe(false);
    const resolved = v.resolve("openai");
    expect(resolved?.value).toBe(SENTINEL);
    expect(resolved?.id).toBe(created.id);
    expect(v.resolve("outro")).toBeUndefined();
  });

  test("uma ativa por provider; activate troca; rotate re-cifra; remove apaga", () => {
    const { path } = tmpVault();
    const v = new Vault(path, fakeBackend);
    const a = v.create({ providerId: "openai", label: "a", secret: "valor-a" });
    const b = v.create({ providerId: "openai", label: "b", secret: "valor-b" });
    expect(v.resolve("openai")?.id).toBe(b.id); // create deixa a nova ativa
    v.activate(a.id);
    expect(v.resolve("openai")?.id).toBe(a.id);
    expect(v.list().filter((c) => c.active)).toHaveLength(1);
    v.rotate(a.id, "valor-novo");
    expect(v.resolve("openai")?.value).toBe("valor-novo");
    expect(v.remove(a.id)).toBe(true);
    expect(v.remove(a.id)).toBe(false);
    // a ativa foi removida e a b estava inativa desde activate(a): nenhuma ativa sobra
    expect(v.resolve("openai")).toBeUndefined();
    v.activate(b.id);
    expect(v.resolve("openai")?.id).toBe(b.id);
  });

  test("rejects an empty secret and a label that looks like a secret (I-03)", () => {
    const { path } = tmpVault();
    const v = new Vault(path, fakeBackend);
    expect(() => v.create({ providerId: "p", label: "l", secret: "  " })).toThrow(/empty/);
    expect(() => v.create({ providerId: "p", label: FAKE_SK, secret: "x" })).toThrow(/label/);
    expect(existsSync(path)).toBe(false); // nada gravado
  });

  test("opaque revision (PL-3, consumed by the PL-5 rollback): fresh on create/rotate, stable on activate, legacy marker until first rotation; DTO omits it", () => {
    const { path } = tmpVault();
    const v = new Vault(path, fakeBackend);
    const created = v.create({ providerId: "p", label: "l", secret: "valor" });
    const rev = v.read(created.id)?.revision;
    expect(typeof rev).toBe("string");
    expect(rev).not.toBe(VAULT_LEGACY_REVISION);
    v.activate(created.id);
    expect(v.read(created.id)?.revision).toBe(rev); // activation keeps the revision
    v.rotate(created.id, "valor-novo");
    const rotated = v.read(created.id)?.revision;
    expect(typeof rotated).toBe("string");
    expect(rotated).not.toBe(rev); // rotation issues a fresh opaque revision
    expect("revision" in v.list()[0]).toBe(false); // public DTO omits secret and revision
    expect("secret" in v.list()[0]).toBe(false);

    // Legacy entry (no revision on disk) reads as the legacy marker until its first rotation.
    const legacy: VaultStore = {
      version: 1,
      credentials: [{
        id: "cred-legacy00000",
        providerId: "p",
        label: "leg",
        scheme: "plain",
        secret: Buffer.from("valor", "utf8").toString("base64"),
        createdAt: "2026-01-01T00:00:00.000Z",
        lastUsedAt: "2026-01-01T00:00:00.000Z",
        active: true,
      }],
    };
    saveVault(legacy, path);
    expect(loadVault(path).credentials[0]?.revision).toBeUndefined(); // absent on disk
    const v2 = new Vault(path, fakeBackend);
    expect(v2.read("cred-legacy00000")?.revision).toBe(VAULT_LEGACY_REVISION);
    v2.rotate("cred-legacy00000", "valor-novo");
    expect(v2.read("cred-legacy00000")?.revision).not.toBe(VAULT_LEGACY_REVISION);
  });

  test("backend plain grava em claro no arquivo, mas redactSecrets cobre o formato do cofre", () => {
    const { path } = tmpVault();
    const v = new Vault(path, plainBackend);
    v.create({ providerId: "p", label: "l", secret: SENTINEL });
    const raw = readFileSync(path, "utf8");
    expect(raw).toContain(SENTINEL); // plain é explícito (0600)
    expect(redactSecrets(raw)).not.toContain(SENTINEL); // mas nunca sai para log/contexto
    expect(redactSecrets(raw)).toContain("[REDACTED]");
  });
});

describe("fiação: health e profiles (#311 B.1b)", () => {
  test("runHealthCheck traz check vault fora do agregado provider: e avisa plain", async () => {
    const dir = makeTmpDir("astro-vault-");
    new Vault(join(dir, "vault.json"), plainBackend).create({ providerId: "openai", label: "l", secret: SENTINEL });
    const report = await runHealthCheck(project(), { ASTRO_HOME: dir, KEY: "x" }, { fetchLike: okFetch });
    const vault = report.checks.find((c) => c.name === "vault");
    expect(vault).toBeDefined();
    expect(vault!.status).toBe("warn"); // ADR-0019: plain avisa, nunca em silêncio
    expect(vault!.detail).toMatch(/plain/);
    expect(vault!.detail).not.toContain(SENTINEL);
    expect(report.status).toBe("ok"); // check vault não entra no agregado provider:
    expect(JSON.stringify(report)).not.toContain(SENTINEL);
  });

  test("runHealthCheck sem cofre registra vault ausente sem quebrar", async () => {
    const dir = makeTmpDir("astro-vault-");
    const report = await runHealthCheck(project(), { ASTRO_HOME: dir, KEY: "x" }, { fetchLike: okFetch });
    const vault = report.checks.find((c) => c.name === "vault");
    expect(vault!.detail).toMatch(/no vault/);
    expect(vault!.status).toBe("ok");
    expect(report.checks.some((c) => c.status === "warn")).toBe(false);
  });

  test("resolveEffectiveConfig empurra o aviso de cofre plain (surge em session.warnings)", () => {
    const dir = makeTmpDir("astro-vault-");
    new Vault(join(dir, "vault.json"), plainBackend).create({ providerId: "openai", label: "l", secret: SENTINEL });
    const result = resolveEffectiveConfig({
      project: project(),
      store: { version: 1, profiles: [] },
      env: { ASTRO_HOME: dir },
    });
    expect(result.warnings.join(" ")).toMatch(/plain/);
    expect(result.warnings.join(" ")).not.toContain(SENTINEL);
  });
});

describe("PL-5 credential removal compare-and-delete (#668)", () => {
  type RemoveExpected = (id: string, expectedRevision: string) => boolean;
  const removeExpectedOf = (v: Vault): RemoveExpected | undefined =>
    (v as unknown as { removeExpected?: RemoveExpected }).removeExpected;

  test("credential removal deletes only by exact id+expected revision", () => {
    const { path } = tmpVault();
    const v = new Vault(path, fakeBackend);
    const created = v.create({ providerId: "p", label: "l", secret: SENTINEL });
    const revision = v.read(created.id)!.revision!;
    const removeExpected = removeExpectedOf(v);
    expect(typeof removeExpected).toBe("function"); // RED on HEAD: the guarded primitive is absent
    // stale revision after an external rotation: refused, and the new secret is preserved
    v.rotate(created.id, `${SENTINEL}-rotated`);
    expect(removeExpected!(created.id, revision)).toBe(false);
    expect(v.read(created.id)?.value).toBe(`${SENTINEL}-rotated`);
    // the exact current revision deletes
    const current = v.read(created.id)!.revision!;
    expect(removeExpected!(created.id, current)).toBe(true);
    expect(v.read(created.id)).toBeUndefined();
    // unknown id is a no-op, not an error
    expect(removeExpected!("cred-00000000-0000-0000-0000-000000000000", current)).toBe(false);
  });

  test("compare-and-delete refusal carries no secret or revision (I-03)", () => {
    const { path } = tmpVault();
    const v = new Vault(path, fakeBackend);
    const created = v.create({ providerId: "p", label: "l", secret: SENTINEL });
    const revision = v.read(created.id)!.revision!;
    const removeExpected = removeExpectedOf(v);
    expect(typeof removeExpected).toBe("function"); // RED on HEAD
    v.rotate(created.id, `${SENTINEL}-rotated`);
    expect(removeExpected!(created.id, revision)).toBe(false);
    const raw = readFileSync(path, "utf8");
    expect(raw).toContain(created.id); // the id stays on disk by design
    expect(redactSecrets(raw)).not.toContain(SENTINEL);
    const pub = v.list()[0]!;
    expect("secret" in pub).toBe(false);
    expect("revision" in pub).toBe(false);
    expect(JSON.stringify(pub)).not.toContain(revision);
  });
});

describe("CR-3 guarded rotation compare-and-set (#963)", () => {
  test("rotation applies only by exact id+expected revision", () => {
    const { path } = tmpVault();
    const v = new Vault(path, fakeBackend);
    const created = v.create({ providerId: "p", label: "l", secret: SENTINEL });
    const revision = v.read(created.id)!.revision!;

    // stale revision after an external rotation: refused, and the new secret is preserved
    v.rotate(created.id, `${SENTINEL}-external`);
    expect(v.rotateExpected(created.id, revision, `${SENTINEL}-mine`)).toBe(false);
    expect(v.read(created.id)?.value).toBe(`${SENTINEL}-external`);

    // the exact current revision applies and issues a fresh revision
    const current = v.read(created.id)!.revision!;
    expect(v.rotateExpected(created.id, current, `${SENTINEL}-next`)).toBe(true);
    expect(v.read(created.id)?.value).toBe(`${SENTINEL}-next`);
    expect(v.read(created.id)!.revision).not.toBe(current);

    // unknown id never resurrects or creates an entry
    expect(v.rotateExpected("cred-00000000-0000-0000-0000-000000000000", current, SENTINEL)).toBe(false);
    expect(v.list().length).toBe(1);
  });

  test("a refused rotation leaves no secret in the store (I-03)", () => {
    const { path } = tmpVault();
    const v = new Vault(path, fakeBackend);
    const created = v.create({ providerId: "p", label: "l", secret: SENTINEL });
    const revision = v.read(created.id)!.revision!;
    v.rotate(created.id, `${SENTINEL}-external`);
    expect(v.rotateExpected(created.id, revision, SENTINEL)).toBe(false);
    expect(redactSecrets(readFileSync(path, "utf8"))).not.toContain(SENTINEL);
  });
});
