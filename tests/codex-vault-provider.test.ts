/**
 * ADR-0043 (#963): the provider authorizes from the vault grant, keeps the CLI
 * file as a read-only fallback, persists a rotation under compare-and-set and
 * never lets health report a vault-only install as unavailable.
 */
import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { validateConfig } from "../src/core/config";
import { runHealthCheck } from "../src/health";
import { CodexOAuthProvider } from "../src/providers/codex-oauth";
import { TurnCredentialGuard } from "../src/providers/attempt";
import { codexVaultProviderId, saveCodexVault, type CodexVaultTokens } from "../src/providers/codex-vault";
import type { CompletionRequest, ProviderError } from "../src/providers/types";
import { Vault, vaultPath, type VaultBackend } from "../src/vault";
import { makeTmpDir } from "./tmp";

const plain: VaultBackend = { scheme: "plain", protect: (s) => s, unprotect: (s) => s };

const jwt = (payload: object) =>
  ["e30", Buffer.from(JSON.stringify(payload)).toString("base64url"), "sig"].join(".");

const sse = (events: object[]) =>
  new Response(
    events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n",
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );

const done = () => sse([{ type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1 } } }]);

const request: CompletionRequest = { model: "gpt-5.5", messages: [{ role: "user", content: "oi" }] };

function vault(home?: Record<string, string>): Vault {
  return home === undefined
    ? new Vault(join(makeTmpDir("astro-codex-vault-provider-"), "vault.json"), plain)
    : new Vault(vaultPath(home));
}

const grant = (account: string, exp = 4102444800): CodexVaultTokens => ({
  accessToken: jwt({ exp }),
  refreshToken: ["refresh", account].join("-"),
  accountId: account,
  expiresAt: exp,
});

function cliFile(content: string): string {
  const path = join(makeTmpDir("astro-codex-cli-"), "auth.json");
  writeFileSync(path, content, "utf8");
  return path;
}

test("authorizes from the vault even when the CLI file does not exist", async () => {
  const store = vault();
  const tokens = grant("acct_v");
  saveCodexVault(store, tokens);

  const seen: string[] = [];
  const fetchFn = async (_url: string, init?: RequestInit) => {
    seen.push(new Headers(init?.headers).get("authorization") ?? "");
    return done();
  };
  const missing = join(makeTmpDir("astro-codex-missing-"), "auth.json");
  const provider = new CodexOAuthProvider({ credentialsPath: missing, fetchFn, vault: store });

  await provider.complete(request);

  expect(seen).toEqual([`Bearer ${tokens.accessToken}`]);
});

test("without a vault entry the read-only CLI file still authorizes", async () => {
  const path = join(makeTmpDir("astro-codex-fallback-"), "auth.json");
  const accessToken = jwt({ exp: 4102444800 });
  writeFileSync(path, JSON.stringify({ tokens: { access_token: accessToken, refresh_token: "r1", account_id: "acct_file" } }));

  const seen: string[] = [];
  const fetchFn = async (_url: string, init?: RequestInit) => {
    seen.push(new Headers(init?.headers).get("chatgpt-account-id") ?? "");
    return done();
  };
  const provider = new CodexOAuthProvider({ credentialsPath: path, fetchFn, vault: vault() });

  await provider.complete(request);

  expect(seen).toEqual(["acct_file"]);
});

test("two active accounts fail closed with a count and no account id", async () => {
  const store = vault();
  saveCodexVault(store, grant("acct_a"));
  saveCodexVault(store, grant("acct_b"));

  const provider = new CodexOAuthProvider({
    credentialsPath: join(makeTmpDir("astro-codex-ambiguous-"), "auth.json"),
    fetchFn: async () => done(),
    vault: store,
  });

  const error = (await provider.complete(request).catch((value) => value)) as ProviderError;
  expect(error.message).toMatch(/more than one active/i);
  expect(error.message).toContain("2");
  expect(error.message).not.toContain("acct_a");
  expect(error.message).not.toContain("acct_b");
});

test("a refresh rotates the vault entry and leaves the CLI file byte-identical", async () => {
  const store = vault();
  saveCodexVault(store, { ...grant("acct_r", 1), idToken: "id-token-kept" });
  const cliContent = '{"tokens":{"access_token":"cli-owned"}}\n';
  const path = cliFile(cliContent);

  const fetchFn = async (url: string) => {
    if (url.includes("/oauth/token")) {
      return Response.json({ access_token: jwt({ exp: 4102444800 }), refresh_token: "rotated" });
    }
    return done();
  };
  const provider = new CodexOAuthProvider({ credentialsPath: path, fetchFn, vault: store });

  await provider.complete(request);

  const stored = JSON.parse(store.resolve("codex-oauth:acct_r")!.value) as CodexVaultTokens;
  expect(stored.refreshToken).toBe("rotated");
  // a refresh response carries no id_token: the entry keeps the one the login wrote
  expect(stored.idToken).toBe("id-token-kept");
  expect(readFileSync(path, "utf8")).toBe(cliContent);
});

test("switching from the vault grant to the CLI file inside a turn is rejected", async () => {
  const store = vault();
  const tokens = grant("acct_switch");
  saveCodexVault(store, tokens);
  // The file carries the same secret and the same account, so only the source
  // differs: without the origin in the compared material the switch would pass.
  const path = cliFile(
    JSON.stringify({ tokens: { access_token: tokens.accessToken, refresh_token: tokens.refreshToken, account_id: tokens.accountId } }),
  );
  const guard = new TurnCredentialGuard();
  const provider = new CodexOAuthProvider({
    credentialsPath: path,
    fetchFn: async () => done(),
    vault: store,
    credentialGuard: guard,
  });

  await provider.complete(request); // authorized by the vault grant
  store.remove(store.list()[0]!.id); // the grant disappears mid-turn

  const error = (await provider.complete(request).catch((value) => value)) as ProviderError & { code?: string };
  expect(error.errClass).toBe("auth");
  expect(error.code).toBe("credential_changed");
  expect(error.message).not.toContain("acct_");
});

test("a refresh sourced from the file never writes to the vault", async () => {
  const store = vault();
  const path = cliFile(JSON.stringify({ tokens: { access_token: jwt({ exp: 1 }), refresh_token: "r1", account_id: "acct_file" } }));

  const fetchFn = async (url: string) => {
    if (url.includes("/oauth/token")) {
      return Response.json({ access_token: jwt({ exp: 4102444800 }), refresh_token: "rotated" });
    }
    return done();
  };
  const provider = new CodexOAuthProvider({ credentialsPath: path, fetchFn, vault: store });

  await provider.complete(request);

  expect(store.list()).toEqual([]);
});

test("a vault grant that does not parse fails closed instead of using the file", async () => {
  const store = vault();
  store.create({ providerId: codexVaultProviderId("acct_bad"), label: "acct_bad", secret: "{not json" });
  const path = cliFile(JSON.stringify({ tokens: { access_token: jwt({ exp: 4102444800 }), refresh_token: "r1", account_id: "acct_file" } }));

  const provider = new CodexOAuthProvider({
    credentialsPath: path,
    fetchFn: async () => done(),
    vault: store,
  });

  await expect(provider.complete(request)).rejects.toThrow(/log in again/i);
});

test("a rotated grant for another account fails as auth and names the vault ref", async () => {
  const store = vault();
  saveCodexVault(store, grant("acct_r", 1));

  const fetchFn = async (url: string) => {
    if (url.includes("/oauth/token")) {
      return Response.json({
        access_token: jwt({ exp: 4102444800, "https://api.openai.com/auth": { chatgpt_account_id: "acct_other" } }),
        refresh_token: "rotated",
      });
    }
    return done();
  };
  const provider = new CodexOAuthProvider({
    credentialsPath: join(makeTmpDir("astro-codex-mismatch-"), "auth.json"),
    fetchFn,
    vault: store,
  });

  const error = (await provider.complete(request).catch((value) => value)) as ProviderError;
  expect(error.errClass).toBe("auth");
  const entryId = store.list().find((entry) => entry.providerId === "codex-oauth:acct_r")!.id;
  expect(error.message).toContain(`vault:${entryId}`);
  expect(error.message).not.toContain("acct_r");
  expect(error.message).not.toContain("acct_other");
});

test("a rotation that lost the compare-and-set fails closed and is not overwritten", async () => {
  const store = vault();
  saveCodexVault(store, grant("acct_cas", 1));
  const entryId = store.list().find((entry) => entry.providerId === "codex-oauth:acct_cas")!.id;
  const external = JSON.stringify({ ...grant("acct_cas"), refreshToken: "external-lineage" });

  const fetchFn = async (url: string) => {
    if (url.includes("/oauth/token")) {
      // another ASTRO process rotates the entry while this refresh is in flight
      store.rotate(entryId, external);
      return Response.json({ access_token: jwt({ exp: 4102444800 }), refresh_token: "mine" });
    }
    return done();
  };
  const provider = new CodexOAuthProvider({
    credentialsPath: join(makeTmpDir("astro-codex-cas-"), "auth.json"),
    fetchFn,
    vault: store,
  });

  const error = (await provider.complete(request).catch((value) => value)) as ProviderError;
  expect(error.errClass).toBe("auth");
  expect(error.message).toMatch(/retry|log in again/i);

  // the newer lineage survives: the stale refresh never overwrites it
  const kept = JSON.parse(store.resolve("codex-oauth:acct_cas")!.value) as CodexVaultTokens;
  expect(kept.refreshToken).toBe("external-lineage");
});

test("health reports a vault-only install as available", async () => {
  const home = { ASTRO_HOME: makeTmpDir("astro-codex-health-home-") };
  saveCodexVault(new Vault(vaultPath(home)), grant("acct_h"));

  const config = validateConfig({
    providers: {
      c: { kind: "codex-oauth", credentialsPath: join(makeTmpDir("astro-codex-health-missing-"), "auth.json") },
    },
    models: [{ provider: "c", id: "gpt-5.5", tags: ["writing-code"], context: 8192 }],
    agent: { model: "c/gpt-5.5", maxSteps: 1, tools: [] },
    paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
  });

  const report = await runHealthCheck(config, home);
  const check = report.checks.find((entry) => entry.name === "provider:c")!;
  expect(check.status).toBe("ok");
  expect(check.detail ?? "").toMatch(/vault/i);
});

test("health names the vault path when it cannot read it", async () => {
  const home = { ASTRO_HOME: makeTmpDir("astro-health-corrupt-") };
  writeFileSync(vaultPath(home), "{not a vault");
  const config = validateConfig({
    providers: { c: { kind: "codex-oauth", credentialsPath: join(makeTmpDir("astro-health-gone-"), "auth.json") } },
    models: [{ provider: "c", id: "gpt-5.5", tags: ["writing-code"], context: 8192 }],
    agent: { model: "c/gpt-5.5", maxSteps: 1, tools: [] },
    paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
  });

  const check = (await runHealthCheck(config, home)).checks.find((entry) => entry.name === "provider:c")!;

  expect(check.status).toBe("down");
  expect(check.detail).toContain(vaultPath(home));
  expect(check.detail).toMatch(/repair|remove/i);
});

test("health ambiguity names the vault path", async () => {
  const home = { ASTRO_HOME: makeTmpDir("astro-health-amb-") };
  const store = new Vault(vaultPath(home));
  for (const account of ["acct_one", "acct_two"]) {
    saveCodexVault(store, {
      accessToken: jwt({ exp: 4102444800 }),
      refreshToken: "refresh",
      accountId: account,
      expiresAt: 4102444800,
    });
  }
  const config = validateConfig({
    providers: { c: { kind: "codex-oauth", credentialsPath: join(makeTmpDir("astro-health-gone-"), "auth.json") } },
    models: [{ provider: "c", id: "gpt-5.5", tags: ["writing-code"], context: 8192 }],
    agent: { model: "c/gpt-5.5", maxSteps: 1, tools: [] },
    paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
  });

  const check = (await runHealthCheck(config, home)).checks.find((entry) => entry.name === "provider:c")!;

  expect(check.status).toBe("down");
  expect(check.detail).toContain(vaultPath(home));
});

test("a corrupt vault fails the turn as auth before the network", async () => {
  const home = makeTmpDir("astro-codex-corrupt-home-");
  writeFileSync(vaultPath({ ASTRO_HOME: home }), "{not a vault");
  let calls = 0;
  const provider = new CodexOAuthProvider({
    credentialsPath: join(makeTmpDir("astro-codex-corrupt-cli-"), "auth.json"),
    fetchFn: async () => {
      calls++;
      return done();
    },
    vault: new Vault(vaultPath({ ASTRO_HOME: home })),
  });

  const error = (await provider.complete(request).catch((value) => value)) as ProviderError;
  expect(error.errClass).toBe("auth");
  expect(error.message).toMatch(/unreadable/i);
  expect(error.message).toContain(home);
  expect(calls).toBe(0); // nothing reached the network
});

test("the ambiguity error names the vault path", async () => {
  const store = vault();
  saveCodexVault(store, grant("acct_a"));
  saveCodexVault(store, grant("acct_b"));
  const provider = new CodexOAuthProvider({
    credentialsPath: join(makeTmpDir("astro-codex-amb-path-"), "auth.json"),
    fetchFn: async () => done(),
    vault: store,
  });

  const error = (await provider.complete(request).catch((value) => value)) as ProviderError;
  expect(error.message).toContain(store.path);
});

test("a vault that turns unreadable after the CAS still fails as auth", async () => {
  const real = vault();
  saveCodexVault(real, grant("acct_cas", 1));
  // The vault works until the CAS is lost, then the follow-up read throws: the
  // test must reach the post-CAS guard, not fail earlier in vaultGrant.
  let casLost = false;
  const stub = {
    path: real.path,
    list: () => real.list(),
    read: (id: string) => real.read(id),
    resolve: (id: string) => {
      if (casLost) throw new Error("invalid vault at stub");
      return real.resolve(id);
    },
    removeExpected: () => false,
    rotateExpected: () => {
      casLost = true;
      return false;
    },
  } as unknown as Vault;
  const calls: string[] = [];
  const provider = new CodexOAuthProvider({
    credentialsPath: join(makeTmpDir("astro-codex-cas-auth-"), "auth.json"),
    fetchFn: async (url: string) => {
      calls.push(url);
      return url.includes("/oauth/token")
        ? Response.json({ access_token: jwt({ exp: 4102444800 }), refresh_token: "rotated" })
        : done();
    },
    vault: stub,
  });

  const error = (await provider.complete(request).catch((value) => value)) as ProviderError;
  expect(calls.some((url) => url.includes("/oauth/token"))).toBe(true); // the refresh ran
  expect(error.errClass).toBe("auth");
  expect(error.message).toMatch(/unreadable/i);
  expect(error.message).toContain(real.path);
});

test("a readable but invalid fallback file is reported instead of ok", async () => {
  const home = { ASTRO_HOME: makeTmpDir("astro-health-invalid-file-") };
  const bad = join(makeTmpDir("astro-health-invalid-auth-"), "auth.json");
  writeFileSync(bad, JSON.stringify({ tokens: { access_token: "x" } })); // no refresh token
  const config = validateConfig({
    providers: { c: { kind: "codex-oauth", credentialsPath: bad } },
    models: [{ provider: "c", id: "gpt-5.5", tags: ["writing-code"], context: 8192 }],
    agent: { model: "c/gpt-5.5", maxSteps: 1, tools: [] },
    paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
  });

  const check = (await runHealthCheck(config, home)).checks.find((entry) => entry.name === "provider:c")!;

  expect(check.status).toBe("down");
  expect(check.detail).toMatch(/cannot be used/i);
  expect(check.detail).toContain(bad);
});

test("two grants with a broken first blob still report the ambiguity", async () => {
  const real = vault();
  saveCodexVault(real, grant("acct_one"));
  saveCodexVault(real, grant("acct_two"));
  // The first entry cannot be decrypted: the ambiguity action must win over
  // "repair the vault", because removing one entry is what the user has to do.
  const stub = {
    path: real.path,
    list: () => real.list(),
    read: () => undefined,
    resolve: () => {
      throw new Error("invalid blob");
    },
    removeExpected: () => false,
    rotateExpected: () => false,
  } as unknown as Vault;
  const provider = new CodexOAuthProvider({
    credentialsPath: join(makeTmpDir("astro-codex-amb-broken-"), "auth.json"),
    fetchFn: async () => done(),
    vault: stub,
  });

  const error = (await provider.complete(request).catch((value) => value)) as ProviderError;
  expect(error.message).toMatch(/more than one active/i);
  expect(error.message).toContain(real.path);
});

test("credentialSourceRef follows the vault state and never guesses", () => {
  const path = join(makeTmpDir("astro-codex-ref-"), "auth.json");
  const build = (v?: Vault): CodexOAuthProvider => new CodexOAuthProvider({
    credentialsPath: path,
    fetchFn: async () => done(),
    ...(v === undefined ? {} : { vault: v }),
  });

  // No vault configured: the read-only file is the only source.
  expect(build().credentialSourceRef()).toBe(path);

  // Empty vault: no grant, so the fallback file.
  const empty = vault();
  expect(build(empty).credentialSourceRef()).toBe(path);

  // One active grant: the entry that will serve, by its exact id.
  const single = vault();
  saveCodexVault(single, grant("acct_ref"));
  const id = single.list()[0]!.id;
  expect(build(single).credentialSourceRef()).toBe(`vault:${id}`);

  // Two active grants: the provider refuses to choose, so no source is claimed
  // (the same state `validTokens` rejects as auth).
  const ambiguous = vault();
  saveCodexVault(ambiguous, grant("acct_a"));
  saveCodexVault(ambiguous, grant("acct_b"));
  expect(build(ambiguous).credentialSourceRef()).toBeUndefined();

  // A codex entry whose secret does not parse is unusable, not a file fallback.
  const broken = vault();
  broken.create({ providerId: codexVaultProviderId("acct_broken"), label: "broken", secret: "not json" }, new Date());
  expect(build(broken).credentialSourceRef()).toBeUndefined();
});
