import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSecretHandlers } from "../src/tui/vault-secret";
import { Vault, type VaultBackend } from "../src/vault";

const plain: VaultBackend = { scheme: "plain", protect: (s) => s, unprotect: (s) => s };

function makeVault(): Vault {
  return new Vault(join(mkdtempSync(join(tmpdir(), "astro-vault-352-")), "vault.json"), plain);
}

describe("createSecretHandlers rollback (#352)", () => {
  test("descartar a credencial nova restaura a ativa anterior", () => {
    const vault = makeVault();
    const previous = vault.create({ providerId: "p", label: "antiga", secret: "a" });
    const handlers = createSecretHandlers(vault);
    const ref = handlers.saveSecret("p", "nova");
    expect(ref).toMatch(/^vault:cred-/);
    expect(vault.resolve("p")?.id).toBe(ref.slice("vault:".length));
    handlers.discardSecret(ref);
    expect(vault.resolve("p")?.id).toBe(previous.id);
    expect(vault.list().map((item) => item.id)).toEqual([previous.id]);
  });

  test("dois saves seguidos: descartar os dois restaura a credencial original", () => {
    const vault = makeVault();
    const original = vault.create({ providerId: "p", label: "original", secret: "o" });
    const handlers = createSecretHandlers(vault);
    const first = handlers.saveSecret("p", "um");
    const second = handlers.saveSecret("p", "dois");
    handlers.discardSecret(second);
    expect(vault.resolve("p")?.id).toBe(first.slice("vault:".length));
    handlers.discardSecret(first);
    expect(vault.resolve("p")?.id).toBe(original.id);
    expect(vault.list().map((item) => item.id)).toEqual([original.id]);
  });

  test("cofre corrompido no rollback não lança", () => {
    const vault = makeVault();
    const handlers = createSecretHandlers(vault);
    const ref = handlers.saveSecret("p", "x");
    writeFileSync(vault.path, "{ inválido");
    expect(() => handlers.discardSecret(ref)).not.toThrow();
  });

  test("ref inválida ou desconhecida é no-op", () => {
    const vault = makeVault();
    const active = vault.create({ providerId: "p", label: "a", secret: "a" });
    const handlers = createSecretHandlers(vault);
    handlers.discardSecret("KEY");
    handlers.discardSecret("vault:cred-nao-existe-0000");
    expect(vault.resolve("p")?.id).toBe(active.id);
    expect(vault.list()).toHaveLength(1);
  });
});

describe("PL-5 rollback compare-and-delete (#668)", () => {
  // Canary built at runtime so no key literal enters the diff (I-03 zero-secret gate).
  const CANARY = ["sentinel", "-", "pl5-rollback", "-", "do-not-store"].join("");

  test("discardSecret preserves preexisting and externally changed credentials", () => {
    const vault = makeVault();
    const preexisting = vault.create({ providerId: "p", label: "preexistente", secret: "valor-antigo" });
    const handlers = createSecretHandlers(vault);

    // A preexisting ref (never returned by this handler's saveSecret) is ignored.
    handlers.discardSecret(`vault:${preexisting.id}`);
    expect(vault.list().map((item) => item.id)).toEqual([preexisting.id]);
    expect(vault.resolve("p")?.id).toBe(preexisting.id);

    // External rotation of the transaction-created credential changes its opaque
    // revision: discard must raise a typed conflict and delete/reactivate nothing.
    const ref = handlers.saveSecret("p", CANARY);
    const createdId = ref.slice("vault:".length);
    const revisionBefore = vault.read(createdId)?.revision;
    expect(typeof revisionBefore).toBe("string");
    vault.rotate(createdId, "valor-rotacionado");
    expect(vault.read(createdId)?.revision).not.toBe(revisionBefore);

    let conflict: unknown;
    try {
      handlers.discardSecret(ref);
    } catch (error) {
      conflict = error;
    }
    expect(conflict).toBeInstanceOf(Error);
    expect((conflict as { code?: string }).code).toBe("vault_rollback_conflict");
    expect(vault.read(createdId)).toBeDefined(); // not deleted
    expect(vault.resolve("p")?.id).toBe(createdId); // previous not reactivated

    // External activation of the previous credential is also a conflict.
    vault.activate(preexisting.id);
    let activationConflict: unknown;
    try {
      handlers.discardSecret(ref);
    } catch (error) {
      activationConflict = error;
    }
    expect((activationConflict as { code?: string }).code).toBe("vault_rollback_conflict");
    expect(vault.read(createdId)).toBeDefined();
    expect(vault.resolve("p")?.id).toBe(preexisting.id); // external activation preserved
  });

  test("discardSecret is conditional and idempotent", () => {
    const dir = mkdtempSync(join(tmpdir(), "astro-vault-pl5-"));
    const path = join(dir, "vault.json");
    // Opaque backend: the canary never lands in clear in the vault file.
    const opaque: VaultBackend = {
      scheme: "dpapi",
      protect: (s) => Buffer.from(s, "utf8").toString("base64"),
      unprotect: (b) => Buffer.from(b, "base64").toString("utf8"),
    };
    const vault = new Vault(path, opaque, { lockTimeoutMs: 50 });
    const original = vault.create({ providerId: "p", label: "original", secret: "valor-original" });
    const handlers = createSecretHandlers(vault);
    const other = createSecretHandlers(vault);

    const ref = handlers.saveSecret("p", CANARY);
    const createdId = ref.slice("vault:".length);
    const revision = vault.read(createdId)?.revision ?? "";
    expect(revision).not.toBe("");

    // Only this handler's own transaction ref is actionable; another handler ignores it.
    other.discardSecret(ref);
    expect(vault.read(createdId)).toBeDefined();

    // The exact unchanged transaction credential is removed; the previous is restored.
    handlers.discardSecret(ref);
    expect(vault.read(createdId)).toBeUndefined();
    expect(vault.resolve("p")?.id).toBe(original.id);
    expect(vault.list().map((item) => item.id)).toEqual([original.id]);

    // Repeated discard has no effect.
    expect(() => handlers.discardSecret(ref)).not.toThrow();
    expect(vault.list().map((item) => item.id)).toEqual([original.id]);
    expect(vault.resolve("p")?.id).toBe(original.id);

    // The rollback runs under the vault lock: a live lock blocks the whole mutation.
    const secondRef = handlers.saveSecret("p", CANARY);
    const secondId = secondRef.slice("vault:".length);
    const lockPath = `${path}.lock`;
    writeFileSync(lockPath, String(process.pid), "utf8"); // live holder: this process
    try {
      try {
        handlers.discardSecret(secondRef);
      } catch {
        // fail-closed may surface a typed error; either way nothing may mutate
      }
    } finally {
      rmSync(lockPath, { force: true });
    }
    expect(vault.read(secondId)).toBeDefined(); // no delete without the lock
    expect(vault.resolve("p")?.id).toBe(secondId); // no reactivate without the lock

    // A changed revision after the fact conflicts; messages/serialization carry no canary/revision.
    vault.rotate(secondId, "valor-rotacionado");
    const rotatedRevision = vault.read(secondId)?.revision ?? "";
    expect(rotatedRevision).not.toBe("");
    let error: unknown;
    try {
      handlers.discardSecret(secondRef);
    } catch (e) {
      error = e;
    }
    const errorText = error === undefined ? "" : `${String(error)} ${JSON.stringify(error)}`;
    const publicJson = JSON.stringify(vault.list());
    expect(errorText).not.toContain(CANARY);
    expect(errorText).not.toContain(rotatedRevision);
    expect(errorText).not.toContain(revision);
    expect(publicJson).not.toContain(CANARY);
    expect(publicJson).not.toContain(rotatedRevision);
    expect(readFileSync(path, "utf8")).not.toContain(CANARY); // opaque backend: never in clear
    expect(vault.read(secondId)).toBeDefined(); // conflict: nothing deleted
    expect(vault.resolve("p")?.id).toBe(secondId); // conflict: nothing reactivated
  });
});
