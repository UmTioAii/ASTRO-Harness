/**
 * CR-5 (#963): logout revokes the ASTRO-owned refresh token and deletes the vault
 * entry. A failed revoke still deletes the local entry and reports a sanitized
 * warning; it never blocks the user and never leaks the token.
 */
import { expect, test } from "bun:test";
import { join } from "node:path";

import { revokeCodexToken } from "../src/providers/codex-auth";
import { codexVaultProviderId, saveCodexVault, type CodexVaultTokens } from "../src/providers/codex-vault";
import { formatCodexLogout, logoutCodex } from "../src/providers/codex-logout";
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

  expect(result).toEqual({ revoked: 0, removed: [], attempted: 0 });
  expect(calls).toEqual([]);
});

test("two active grants need an explicit account", async () => {
  const vault = store();
  saveCodexVault(vault, grant("acct_a"));
  saveCodexVault(vault, grant("acct_b"));
  const { calls, fetchFn } = recorder();

  await expect(logoutCodex({ vault, fetchFn })).rejects.toThrow(/more than one/i);
  expect(calls).toEqual([]); // refused before any network call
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

test("the revoke request refuses redirects and carries the login client id", async () => {
  const seen: Array<RequestInit | undefined> = [];
  const fetchFn = async (_url: string, init?: RequestInit) => {
    seen.push(init);
    return new Response("{}", { status: 200 });
  };

  await revokeCodexToken("refresh-acct_one", fetchFn);

  expect(seen[0]?.redirect).toBe("error");
  expect(seen[0]?.method).toBe("POST");
  const body = new URLSearchParams(String(seen[0]?.body));
  expect(body.get("client_id")).toBe("app_EMoamEEZ73f0CkXaXp7hrann");
});

test("an aborted revoke throws and keeps the entry", async () => {
  const vault = store();
  saveCodexVault(vault, grant("acct_abort"));
  const controller = new AbortController();
  controller.abort();
  const fetchFn = async () => new Response("{}", { status: 200 });

  await expect(logoutCodex({ vault, fetchFn, signal: controller.signal })).rejects.toThrow();
  expect(vault.list().length).toBe(1); // nothing was deleted after a cancelled revoke
});

test("an entry rotated during the revoke has its new token revoked too", async () => {
  const vault = store();
  saveCodexVault(vault, grant("acct_race"));
  const entryId = vault.list()[0]!.id;
  const seen: string[] = [];
  const fetchFn = async (_url: string, init?: RequestInit) => {
    const token = new URLSearchParams(String(init?.body)).get("token")!;
    seen.push(token);
    if (seen.length === 1) {
      // another process refreshes while the revoke is in flight
      vault.rotate(entryId, JSON.stringify({ ...grant("acct_race"), refreshToken: "refresh-second" }));
    }
    return new Response("{}", { status: 200 });
  };

  const result = await logoutCodex({ vault, fetchFn });

  expect(seen).toEqual(["refresh-acct_race", "refresh-second"]);
  expect(result.removed).toEqual(["acct_race"]);
  expect(result.revoked).toBe(2);
  expect(vault.list()).toEqual([]);
});

test("an inactive duplicate of the same account is revoked and removed", async () => {
  const vault = store();
  const providerId = codexVaultProviderId("acct_dup");
  const first = vault.create({ providerId, label: "acct_dup", secret: JSON.stringify(grant("acct_dup")) });
  // a second login in another window creates a new entry and deactivates the first
  vault.create({ providerId, label: "acct_dup", secret: JSON.stringify({ ...grant("acct_dup"), refreshToken: "refresh-new" }) });
  expect(vault.list().filter((entry) => entry.providerId === providerId).length).toBe(2);
  const seen: string[] = [];
  const fetchFn = async (_url: string, init?: RequestInit) => {
    seen.push(new URLSearchParams(String(init?.body)).get("token")!);
    return new Response("{}", { status: 200 });
  };

  const result = await logoutCodex({ vault, fetchFn });

  expect(result.removed).toEqual(["acct_dup"]);
  expect(result.revoked).toBe(2);
  expect(seen.sort()).toEqual(["refresh-acct_dup", "refresh-new"]);
  expect(vault.list()).toEqual([]);
  expect(first.id).toBeTruthy();
});

test("a payload that only carries a refresh token is still revoked", async () => {
  const vault = store();
  vault.create({
    providerId: codexVaultProviderId("acct_partial"),
    label: "acct_partial",
    secret: JSON.stringify({ refreshToken: "refresh-usable", accessToken: "" }),
  });
  const seen: string[] = [];
  const fetchFn = async (_url: string, init?: RequestInit) => {
    seen.push(new URLSearchParams(String(init?.body)).get("token")!);
    return new Response("{}", { status: 200 });
  };

  const result = await logoutCodex({ vault, fetchFn });

  expect(seen).toEqual(["refresh-usable"]);
  expect(result.revoked).toBe(1);
  expect(result.removed).toEqual(["acct_partial"]);
});

test("a revoke that lands after the entry is gone reports the token, not a no-op", () => {
  expect(formatCodexLogout({ removed: [], revoked: 1, attempted: 1 })).toContain("already gone");
  expect(formatCodexLogout({ removed: [], revoked: 0, attempted: 0 })).toBe("no Codex grant in the vault");
  // a failure without a deletion still reports the warning
  const failedOnly = formatCodexLogout({ removed: [], revoked: 0, attempted: 1, failed: 1, warning: "the remote revoke failed" });
  expect(failedOnly).toContain("no Codex grant");
  expect(failedOnly).toContain("warning:");
});

test("a hung revoke hits its deadline, warns and still deletes the entry", async () => {
  const vault = store();
  saveCodexVault(vault, grant("acct_hang"));
  // never answers, but honours the abort signal like a real fetch
  const fetchFn = (_url: string, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    });

  const result = await logoutCodex({ vault, fetchFn, timeoutMs: 5 });

  expect(result.removed).toEqual(["acct_hang"]);
  expect(result.revoked).toBe(0);
  expect(result.warning).toMatch(/revoke/i);
  expect(vault.list()).toEqual([]);
});

test("two conflicting deletes fail loudly and keep the entry", async () => {
  const vault = store();
  saveCodexVault(vault, grant("acct_twist"));
  const entryId = vault.list()[0]!.id;
  let rotations = 0;
  const fetchFn = async () => {
    rotations++;
    vault.rotate(entryId, JSON.stringify({ ...grant("acct_twist"), refreshToken: ["refresh-twist", rotations].join("-") }));
    return new Response("{}", { status: 200 });
  };

  await expect(logoutCodex({ vault, fetchFn })).rejects.toThrow(/kept changing/);
  expect(vault.list().length).toBe(1);
});

test("an entry re-created during the logout is revoked and removed", async () => {
  const vault = store();
  const providerId = codexVaultProviderId("acct_reborn");
  saveCodexVault(vault, grant("acct_reborn"));
  const seen: string[] = [];
  const fetchFn = async (_url: string, init?: RequestInit) => {
    seen.push(new URLSearchParams(String(init?.body)).get("token")!);
    if (seen.length === 1) {
      // a concurrent login deletes and re-creates the entry with a new id
      const current = vault.list()[0]!;
      vault.remove(current.id);
      vault.create({
        providerId,
        label: "acct_reborn",
        secret: JSON.stringify({ ...grant("acct_reborn"), refreshToken: "refresh-reborn" }),
      });
    }
    return new Response("{}", { status: 200 });
  };

  const result = await logoutCodex({ vault, fetchFn });

  expect(seen).toEqual(["refresh-acct_reborn", "refresh-reborn"]);
  expect(result.removed).toEqual(["acct_reborn"]);
  expect(vault.list()).toEqual([]);
});

test("a duplicate whose revoke failed keeps the warning even when the other one succeeds", async () => {
  const vault = store();
  const providerId = codexVaultProviderId("acct_mixed");
  vault.create({ providerId, label: "acct_mixed", secret: JSON.stringify({ ...grant("acct_mixed"), refreshToken: "refresh-old" }) });
  vault.create({ providerId, label: "acct_mixed", secret: JSON.stringify({ ...grant("acct_mixed"), refreshToken: "refresh-new" }) });
  const statuses: Record<string, number> = { "refresh-old": 500, "refresh-new": 200 };
  const fetchFn = async (_url: string, init?: RequestInit) => {
    const token = new URLSearchParams(String(init?.body)).get("token")!;
    return new Response("{}", { status: statuses[token] ?? 200 });
  };

  const result = await logoutCodex({ vault, fetchFn });

  expect(result.removed).toEqual(["acct_mixed"]);
  expect(result.revoked).toBe(1);
  expect(result.warning).toMatch(/revoke/i); // the destroyed token must not vanish silently
  expect(result.attempted).toBe(2);
  expect(formatCodexLogout(result)).toContain("1 of 2"); // two tokens attempted, one revoked
  expect(vault.list()).toEqual([]);
});

test("an inactive duplicate of another account is not touched without its name", async () => {
  const vault = store();
  const activeA = codexVaultProviderId("acct_a");
  vault.create({ providerId: activeA, label: "acct_a", secret: JSON.stringify(grant("acct_a")) });
  const inactiveB = codexVaultProviderId("acct_b");
  vault.create({ providerId: inactiveB, label: "acct_b", secret: JSON.stringify(grant("acct_b")) });
  vault.create({ providerId: inactiveB, label: "acct_b", secret: JSON.stringify({ ...grant("acct_b"), refreshToken: "refresh-b2" }) });
  // simulate a stale state: only the inactive duplicate of acct_b is left
  const entries = vault.list().filter((entry) => entry.providerId === inactiveB);
  const activeEntry = entries.find((entry) => entry.active)!;
  vault.remove(activeEntry.id);
  const seen: string[] = [];
  const fetchFn = async (_url: string, init?: RequestInit) => {
    seen.push(new URLSearchParams(String(init?.body)).get("token")!);
    return new Response("{}", { status: 200 });
  };

  const implicit = await logoutCodex({ vault, fetchFn });
  expect(implicit.removed).toEqual(["acct_a"]);
  expect(vault.list().map((entry) => entry.providerId)).toEqual([codexVaultProviderId("acct_b")]);

  // a named account can still be cleaned up when only its inactive duplicate is left
  const named = await logoutCodex({ vault, fetchFn, account: "acct_b" });
  expect(named.removed).toEqual(["acct_b"]);
  expect(vault.list()).toEqual([]);
});

test("an AbortError from the fetcher itself counts as a failed revoke", async () => {
  const vault = store();
  saveCodexVault(vault, grant("acct_wrap"));
  const fetchFn = async () => {
    throw new DOMException("wrapper timeout", "AbortError");
  };

  const result = await logoutCodex({ vault, fetchFn });

  expect(result.warning).toMatch(/revoke/i);
  expect(result.removed).toEqual(["acct_wrap"]);
  expect(vault.list()).toEqual([]);
});

test("a vault with only inactive entries demands a name and names the candidates", async () => {
  const vault = store();
  const providerId = codexVaultProviderId("acct_left");
  vault.create({ providerId, label: "acct_left", secret: JSON.stringify({ ...grant("acct_left"), refreshToken: "refresh-left" }) });
  vault.create({ providerId, label: "acct_left", secret: JSON.stringify({ ...grant("acct_left"), refreshToken: "refresh-stay" }) });
  const active = vault.list().find((entry) => entry.active)!;
  vault.remove(active.id);
  const { calls, fetchFn } = recorder();

  await expect(logoutCodex({ vault, fetchFn })).rejects.toThrow(/name the account/i);
  await expect(logoutCodex({ vault, fetchFn })).rejects.toThrow(/found: acct_left/);
  expect(calls).toEqual([]);
  expect(vault.list().length).toBe(1); // the inactive entry is preserved
});

test("both tokens of a rotated entry count when both revokes fail", async () => {
  const vault = store();
  saveCodexVault(vault, grant("acct_both"));
  const entryId = vault.list()[0]!.id;
  const seen: string[] = [];
  const fetchFn = async (_url: string, init?: RequestInit) => {
    const token = new URLSearchParams(String(init?.body)).get("token")!;
    seen.push(token);
    if (seen.length === 1) {
      vault.rotate(entryId, JSON.stringify({ ...grant("acct_both"), refreshToken: "refresh-later" }));
    }
    return new Response("{}", { status: 500 });
  };

  const result = await logoutCodex({ vault, fetchFn });

  expect(result.attempted).toBe(2);
  expect(result.failed).toBe(2);
  expect(formatCodexLogout(result)).toContain("2 of 2");
  expect(vault.list()).toEqual([]);
});

test("more entries than the loop ceiling fails loudly and keeps the rest", async () => {
  const vault = store();
  const providerId = codexVaultProviderId("acct_many");
  for (let index = 0; index < 65; index++) {
    vault.create({
      providerId,
      label: "acct_many",
      secret: JSON.stringify({ ...grant("acct_many"), refreshToken: `refresh-${index}` }),
    });
  }
  const fetchFn = async () => new Response("{}", { status: 200 });

  await expect(logoutCodex({ vault, fetchFn })).rejects.toThrow(/kept changing/);
  // exactly one entry left: 64 deletes happened, and the residual entry is what
  // makes the ceiling throw instead of returning a partial success
  expect(vault.list().length).toBe(1);
});

test("a ceiling that lands exactly on the last delete returns normally", async () => {
  const vault = store();
  const providerId = codexVaultProviderId("acct_two_dups");
  for (const index of [0, 1]) {
    vault.create({ providerId, label: "acct_two_dups", secret: JSON.stringify({ ...grant("acct_two_dups"), refreshToken: `refresh-${index}` }) });
  }
  const fetchFn = async () => new Response("{}", { status: 200 });

  const result = await logoutCodex({ vault, fetchFn, maxPasses: 2 });

  expect(result.removed).toEqual(["acct_two_dups"]);
  expect(result.revoked).toBe(2);
  expect(vault.list()).toEqual([]);
});
