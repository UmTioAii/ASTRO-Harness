/**
 * CR-6 (#963): concurrent logical calls in one process share a single refresh.
 * Without it, two calls that start from the same expired grant both POST, one wins
 * the compare-and-set and the other fails with "retry the turn" - a failure this
 * process inflicts on itself.
 */
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { CodexOAuthProvider } from "../src/providers/codex-oauth";
import { saveCodexVault, type CodexVaultTokens } from "../src/providers/codex-vault";
import type { CompletionRequest } from "../src/providers/types";
import { Vault, type VaultBackend } from "../src/vault";
import { makeTmpDir } from "./tmp";

const plain: VaultBackend = { scheme: "plain", protect: (s) => s, unprotect: (s) => s };

const jwt = (payload: object) =>
  ["e30", Buffer.from(JSON.stringify(payload)).toString("base64url"), "sig"].join(".");

const grant = (account: string, exp = 1): CodexVaultTokens => ({
  accessToken: jwt({ exp }),
  refreshToken: `refresh-${account}`,
  accountId: account,
  expiresAt: exp,
});

const request: CompletionRequest = { model: "gpt-5.5", messages: [{ role: "user", content: "oi" }] };

const sse = (events: object[]) =>
  new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n", {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });

const done = () => sse([{ type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1 } } }]);

function store(): Vault {
  return new Vault(join(makeTmpDir("astro-codex-single-flight-"), "vault.json"), plain);
}

test("two concurrent calls sharing an expired grant refresh once", async () => {
  const vault = store();
  saveCodexVault(vault, grant("acct_shared"));
  let refreshCalls = 0;
  const authorized: string[] = [];
  const fetchFn = async (url: string, init?: RequestInit) => {
    if (url.includes("/oauth/token")) {
      refreshCalls++;
      // a slow endpoint guarantees both calls are in flight together
      await new Promise((resolve) => setTimeout(resolve, 20));
      return Response.json({ access_token: jwt({ exp: 4102444800 }), refresh_token: "rotated-shared" });
    }
    authorized.push(new Headers(init?.headers).get("authorization") ?? "");
    return done();
  };
  const provider = new CodexOAuthProvider({
    credentialsPath: join(makeTmpDir("astro-codex-single-flight-cli-"), "auth.json"),
    fetchFn,
    vault,
  });

  await Promise.all([provider.complete(request), provider.complete(request)]);

  expect(refreshCalls).toBe(1);
  const rotated = jwt({ exp: 4102444800 });
  expect(authorized).toEqual([`Bearer ${rotated}`, `Bearer ${rotated}`]);
});

test("a failed refresh is not cached for the next call", async () => {
  const vault = store();
  saveCodexVault(vault, grant("acct_retry"));
  let refreshCalls = 0;
  const fetchFn = async (url: string) => {
    if (url.includes("/oauth/token")) {
      refreshCalls++;
      return refreshCalls === 1
        ? new Response("nope", { status: 500 })
        : Response.json({ access_token: jwt({ exp: 4102444800 }), refresh_token: "rotated" });
    }
    return done();
  };
  const provider = new CodexOAuthProvider({
    credentialsPath: join(makeTmpDir("astro-codex-retry-cli-"), "auth.json"),
    fetchFn,
    vault,
  });

  await expect(provider.complete(request)).rejects.toThrow();
  await provider.complete(request);

  expect(refreshCalls).toBe(2);
});

test("two provider instances in one process share the refresh", async () => {
  const vault = store();
  saveCodexVault(vault, grant("acct_both_instances"));
  let refreshCalls = 0;
  const fetchFn = async (url: string) => {
    if (url.includes("/oauth/token")) {
      refreshCalls++;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return Response.json({ access_token: jwt({ exp: 4102444800 }), refresh_token: "rotated" });
    }
    return done();
  };
  // one config, two instances: the same key the app would use twice
  const credentialsPath = join(makeTmpDir("astro-codex-instance-"), "auth.json");
  const make = () => new CodexOAuthProvider({ credentialsPath, fetchFn, vault });

  await Promise.all([make().complete(request), make().complete(request)]);

  expect(refreshCalls).toBe(1); // process-wide: the TUI and the CLI share the grant
});

test("a cancelled caller does not cancel the refresh for the others", async () => {
  const vault = store();
  saveCodexVault(vault, grant("acct_abort"));
  let refreshCalls = 0;
  let refreshAborted = false;
  let releaseRefresh: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    releaseRefresh = resolve;
  });
  const fetchFn = async (url: string, init?: RequestInit) => {
    if (url.includes("/oauth/token")) {
      refreshCalls++;
      const signal = init?.signal;
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted === true) {
          refreshAborted = true;
          reject(new DOMException("aborted", "AbortError"));
          return;
        }
        signal?.addEventListener("abort", () => {
          refreshAborted = true;
          reject(new DOMException("aborted", "AbortError"));
        });
        void gate.then(resolve);
      });
      return Response.json({ access_token: jwt({ exp: 4102444800 }), refresh_token: "rotated-abort" });
    }
    expect(init?.signal?.aborted).toBe(false); // the survivor reaches the request
    return done();
  };
  const provider = new CodexOAuthProvider({
    credentialsPath: join(makeTmpDir("astro-codex-abort-cli-"), "auth.json"),
    fetchFn,
    vault,
  });
  const controller = new AbortController();
  const cancelled = provider.complete(request, controller.signal).then(() => "ok" as const, () => "aborted" as const);
  const survivor = provider.complete(request);

  await new Promise((resolve) => setTimeout(resolve, 10));
  controller.abort();
  // the cancelled turn stops waiting while the refresh is still gated
  expect(await cancelled).toBe("aborted");
  releaseRefresh!();

  await survivor; // the refresh still lands and the vault is rotated once
  expect(refreshCalls).toBe(1);
  expect(refreshAborted).toBe(false); // a cancelled waiter never aborts the POST
  const stored = JSON.parse(vault.resolve("codex-oauth:acct_abort")!.value) as CodexVaultTokens;
  expect(stored.refreshToken).toBe("rotated-abort");
});

test("the same fallback file shares one refresh too", async () => {
  const path = join(makeTmpDir("astro-codex-file-sf-"), "auth.json");
  writeFileSync(
    path,
    JSON.stringify({ tokens: { access_token: jwt({ exp: 1 }), refresh_token: "refresh-file", account_id: "acct_file" } }),
  );
  let refreshCalls = 0;
  const authorized: string[] = [];
  const fetchFn = async (url: string, init?: RequestInit) => {
    if (url.includes("/oauth/token")) {
      refreshCalls++;
      await new Promise((resolve) => setTimeout(resolve, 15));
      return Response.json({ access_token: jwt({ exp: 4102444800 }), refresh_token: "rotated-file" });
    }
    authorized.push(new Headers(init?.headers).get("authorization") ?? "");
    return done();
  };
  const provider = new CodexOAuthProvider({ credentialsPath: path, fetchFn });

  await Promise.all([provider.complete(request), provider.complete(request)]);

  expect(refreshCalls).toBe(1);
  const rotated = jwt({ exp: 4102444800 });
  expect(authorized).toEqual([`Bearer ${rotated}`, `Bearer ${rotated}`]);
});



test("two vaults in one process never share a refresh", async () => {
  const vaultA = store();
  const vaultB = store();
  saveCodexVault(vaultA, grant("acct_same_id"));
  saveCodexVault(vaultB, grant("acct_same_id"));
  let refreshCalls = 0;
  const fetchFn = async (url: string) => {
    if (url.includes("/oauth/token")) {
      refreshCalls++;
      await new Promise((resolve) => setTimeout(resolve, 15));
      return Response.json({ access_token: jwt({ exp: 4102444800 }), refresh_token: "rotated" });
    }
    return done();
  };
  const a = new CodexOAuthProvider({ credentialsPath: join(makeTmpDir("astro-codex-va-"), "auth.json"), fetchFn, vault: vaultA });
  const b = new CodexOAuthProvider({ credentialsPath: join(makeTmpDir("astro-codex-vb-"), "auth.json"), fetchFn, vault: vaultB });

  await Promise.all([a.complete(request), b.complete(request)]);

  expect(refreshCalls).toBe(2); // each vault keeps its own lineage
});
