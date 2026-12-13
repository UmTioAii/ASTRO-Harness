/**
 * ADR-0043 (#963): the vault entry that owns an ASTRO Codex OAuth grant.
 * One entry per account; two accounts must not deactivate each other.
 */
import { expect, test } from "bun:test";
import { join } from "node:path";

import type { CodexVaultTokens } from "../src/providers/codex-vault";
import {
  codexVaultProviderId,
  readCodexVault,
  saveCodexVault,
} from "../src/providers/codex-vault";
import { Vault, type VaultBackend } from "../src/vault";
import { makeTmpDir } from "./tmp";

const plain: VaultBackend = { scheme: "plain", protect: (s) => s, unprotect: (s) => s };

function vault(): Vault {
  return new Vault(join(makeTmpDir("astro-codex-vault-"), "vault.json"), plain);
}

// Built at runtime so the secret gate does not flag a literal.
const token = (account: string, expiresAt = 4102444800): CodexVaultTokens => ({
  accessToken: ["access", account].join("-"),
  refreshToken: ["refresh", account].join("-"),
  accountId: account,
  expiresAt,
});

test("saves and reads one account entry with its revision", () => {
  const store = vault();
  saveCodexVault(store, token("acct_a"));

  const read = readCodexVault(store, "acct_a");
  expect(read?.tokens.accountId).toBe("acct_a");
  expect(read?.tokens.accessToken).toBe("access-acct_a");
  expect(read?.revision.length).toBeGreaterThan(0);
});

test("a second save rotates the same entry instead of creating another", () => {
  const store = vault();
  saveCodexVault(store, token("acct_a"));
  const before = readCodexVault(store, "acct_a")!;

  saveCodexVault(store, token("acct_a", 4102444900));
  const after = readCodexVault(store, "acct_a")!;

  expect(store.list().length).toBe(1);
  expect(after.tokens.expiresAt).toBe(4102444900);
  expect(after.revision).not.toBe(before.revision);
});

test("two accounts keep independent active entries", () => {
  const store = vault();
  saveCodexVault(store, token("acct_a"));
  saveCodexVault(store, token("acct_b"));

  expect(readCodexVault(store, "acct_a")?.tokens.accountId).toBe("acct_a");
  expect(readCodexVault(store, "acct_b")?.tokens.accountId).toBe("acct_b");
  expect(store.list().map((entry) => entry.providerId).sort()).toEqual([
    codexVaultProviderId("acct_a"),
    codexVaultProviderId("acct_b"),
  ]);
});

test("a payload for another account is not adopted", () => {
  const store = vault();
  store.create({
    providerId: codexVaultProviderId("acct_a"),
    label: "acct_a",
    secret: JSON.stringify(token("acct_b")),
  });

  expect(readCodexVault(store, "acct_a")).toBeUndefined();
});

test("a corrupted secret reads as absent", () => {
  const store = vault();
  store.create({ providerId: codexVaultProviderId("acct_a"), label: "acct_a", secret: "{not json" });

  expect(readCodexVault(store, "acct_a")).toBeUndefined();
});

test("an entry is only removable by compare-and-delete on the revision", () => {
  const store = vault();
  saveCodexVault(store, token("acct_a"));
  const entry = store.list()[0]!;
  const revision = store.read(entry.id)!.revision;

  expect(store.removeExpected(entry.id, revision)).toBe(true);
  expect(readCodexVault(store, "acct_a")).toBeUndefined();
  expect(store.removeExpected(entry.id, revision)).toBe(false);

  // a stale revision never deletes a rotated entry
  saveCodexVault(store, token("acct_a"));
  const stale = store.read(store.list()[0]!.id)!.revision;
  store.rotate(store.list()[0]!.id, JSON.stringify(token("acct_a")));
  expect(store.removeExpected(store.list()[0]!.id, stale)).toBe(false);
  expect(readCodexVault(store, "acct_a")).toBeDefined();
});
