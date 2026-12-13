/**
 * CR-5 (#963): logout revokes the ASTRO-owned refresh token and deletes the vault
 * entry. A failed revoke still deletes the local entry and reports a sanitized
 * warning; it never blocks the user and never leaks the token.
 */
import { expect, test } from "bun:test";
import { join } from "node:path";

import { revokeCodexToken } from "../src/providers/codex-auth";
import { codexVaultProviderId, saveCodexVault, type CodexVaultTokens } from "../src/providers/codex-vault";
import { logoutCodex } from "../src/providers/codex-logout";
import { Vault, type VaultBackend } from "../src/vault";
import { makeTmpDir } from "./tmp";

const plain: VaultBackend = { scheme: "plain", protect: (s) => s, unprotect: (s) => s };

const jwt = (payload: object) =>
  ["e30", Buffer.from(JSON.stringify(payload)).toString("base64url"), "sig"].join(".");

const grant = (account: string): CodexVaultTokens => ({
  accessToken: jwt({ exp: 4102444800 }),
  refreshToken: ["refresh", account].join("-"),
  accountId: account,
  expiresAt: 4102444800,
});

function store(): Vault {
  return new Vault(join(makeTmpDir("astro-codex-logout-"), "vault.json"), plain);
}

/** Records every revoke request so the test can prove what was sent. */
function recorder(status = 200) {
  const calls: Array<{ url: string; body: string; contentType: string | null }> = [];
  const fetchFn = async (url: string, init?: RequestInit) => {
    calls.push({
      url,
      body: String(init?.body ?? ""),
      contentType: new Headers(init?.headers).get("content-type"),
    });
    return new Response("{}", { status });
  };
  return { calls, fetchFn };
}

test("revokes the grant with the form body the endpoint expects", async () => {
  const { calls, fetchFn } = recorder();

  expect(await revokeCodexToken("refresh-acct_one", fetchFn)).toBe(true);

  expect(calls).toHaveLength(1);
  expect(calls[0]!.url).toBe("https://auth.openai.com/oauth/revoke");
  expect(calls[0]!.contentType).toContain("application/x-www-form-urlencoded");
  const body = new URLSearchParams(calls[0]!.body);
  expect(body.get("token")).toBe("refresh-acct_one");
  expect(body.get("token_type_hint")).toBe("refresh_token");
  expect(body.get("client_id")).toBeTruthy();
});

test("a rejected revoke returns false instead of throwing", async () => {
  const { fetchFn } = recorder(400);
  expect(await revokeCodexToken("refresh-acct_one", fetchFn)).toBe(false);
});

test("a network failure while revoking returns false", async () => {
  const fetchFn = async () => {
    throw new Error("connection reset");
  };
  expect(await revokeCodexToken("refresh-acct_one", fetchFn)).toBe(false);
});

test("logout revokes the token and deletes the entry", async () => {
  const vault = store();
  saveCodexVault(vault, grant("acct_out"));
  const { calls, fetchFn } = recorder();

  const result = await logoutCodex({ vault, fetchFn });

  expect(result.revoked).toBe(1);
  expect(result.removed).toEqual(["acct_out"]);
  expect(result.warning).toBeUndefined();
  expect(calls[0]!.body).toContain("refresh-acct_out");
  expect(vault.list()).toEqual([]);
});

test("a failed revoke still deletes the entry and warns without the token", async () => {
  const vault = store();
  saveCodexVault(vault, grant("acct_drop"));
  const { fetchFn } = recorder(500);

  const result = await logoutCodex({ vault, fetchFn });

  expect(result.revoked).toBe(0);
  expect(result.removed).toEqual(["acct_drop"]);
  expect(result.warning).toMatch(/revoke/i);
  expect(JSON.stringify(result)).not.toContain("refresh-acct_drop");
  expect(vault.list()).toEqual([]);
});

test("logout with no grant does nothing and touches no network", async () => {
  const vault = store();
  const { calls, fetchFn } = recorder();

  const result = await logoutCodex({ vault, fetchFn });

  expect(result).toEqual({ revoked: 0, removed: [] });
  expect(calls).toEqual([]);
});

test("two active grants need an explicit account", async () => {
  const vault = store();
  saveCodexVault(vault, grant("acct_a"));
  saveCodexVault(vault, grant("acct_b"));
  const { fetchFn } = recorder();

  await expect(logoutCodex({ vault, fetchFn })).rejects.toThrow(/more than one/i);
  expect(vault.list().length).toBe(2); // nothing was removed
});

test("an explicit account removes only that entry", async () => {
  const vault = store();
  saveCodexVault(vault, grant("acct_a"));
  saveCodexVault(vault, grant("acct_b"));
  const { fetchFn } = recorder();

  const result = await logoutCodex({ vault, fetchFn, account: "acct_b" });

  expect(result.removed).toEqual(["acct_b"]);
  const left = vault.list().map((entry) => entry.providerId);
  expect(left).toEqual([codexVaultProviderId("acct_a")]);
});

test("an unusable entry is deleted without attempting a revoke", async () => {
  const vault = store();
  vault.create({ providerId: codexVaultProviderId("acct_bad"), label: "acct_bad", secret: "{not json" });
  const { calls, fetchFn } = recorder();

  const result = await logoutCodex({ vault, fetchFn });

  expect(calls).toEqual([]);
  expect(result.removed).toEqual(["acct_bad"]);
  expect(vault.list()).toEqual([]);
});
