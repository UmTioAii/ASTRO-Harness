/**
 * ADR-0043 (#963): the provider authorizes from the vault grant, keeps the CLI
 * file as a read-only fallback and persists a rotated token.
 */
import { expect, test } from "bun:test";
import { join } from "node:path";

import { CodexOAuthProvider } from "../src/providers/codex-oauth";
import { saveCodexVault, type CodexVaultTokens } from "../src/providers/codex-vault";
import type { CompletionRequest } from "../src/providers/types";
import { Vault, type VaultBackend } from "../src/vault";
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

function vault(): Vault {
  return new Vault(join(makeTmpDir("astro-codex-vault-provider-"), "vault.json"), plain);
}

const grant = (account: string, exp = 4102444800): CodexVaultTokens => ({
  accessToken: jwt({ exp }),
  refreshToken: ["refresh", account].join("-"),
  accountId: account,
  expiresAt: exp,
});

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
  await Bun.write(path, JSON.stringify({ tokens: { access_token: accessToken, refresh_token: "r1", account_id: "acct_file" } }));

  const seen: string[] = [];
  const fetchFn = async (_url: string, init?: RequestInit) => {
    seen.push(new Headers(init?.headers).get("chatgpt-account-id") ?? "");
    return done();
  };
  const provider = new CodexOAuthProvider({ credentialsPath: path, fetchFn, vault: vault() });

  await provider.complete(request);

  expect(seen).toEqual(["acct_file"]);
});

test("two active accounts fail closed instead of guessing", async () => {
  const store = vault();
  saveCodexVault(store, grant("acct_a"));
  saveCodexVault(store, grant("acct_b"));

  const provider = new CodexOAuthProvider({
    credentialsPath: join(makeTmpDir("astro-codex-ambiguous-"), "auth.json"),
    fetchFn: async () => done(),
    vault: store,
  });

  await expect(provider.complete(request)).rejects.toThrow(/more than one active/i);
});

test("a refresh rotates the vault entry, not the CLI file", async () => {
  const store = vault();
  saveCodexVault(store, grant("acct_r", 1));

  const fetchFn = async (url: string) => {
    if (url.includes("/oauth/token")) {
      return Response.json({ access_token: jwt({ exp: 4102444800 }), refresh_token: "rotated" });
    }
    return done();
  };
  const provider = new CodexOAuthProvider({ credentialsPath: "/nonexistent/auth.json", fetchFn, vault: store });

  await provider.complete(request);

  const stored = JSON.parse(store.resolve("codex-oauth:acct_r")!.value) as CodexVaultTokens;
  expect(stored.refreshToken).toBe("rotated");
});
