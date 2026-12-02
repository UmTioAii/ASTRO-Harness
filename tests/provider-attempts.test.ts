/**
 * PL-3 RED (Task 3, Steps 1-2 of the provider-lifecycle plan, #668): one
 * logical provider call captures provider/model/endpoint/credential
 * atomically; every same-provider retry (adapter-internal and outer C6)
 * reuses that attempt; a later logical call rejects a credential that changed
 * during the turn before fetch (`code: "credential_changed"`, `errClass:
 * "auth"`); the next turn accepts the new pair. Codex cannot change
 * account/file/refresh claim within a turn. Profile fallback retains only its
 * sticky route with a fresh adapter capture. Captures are private,
 * non-enumerable and redacted in JSON (I-03).
 *
 * `src/providers/attempt.ts` is the prospective Step-4 module: the dynamic
 * import below is the expected module-missing RED until it exists. All other
 * assertions run against the current providers and fail on the missing
 * behaviour, not on setup.
 */
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveCredentialValue } from "../src/credential-ref";
import { CodexOAuthProvider } from "../src/providers/codex-oauth";
import { FallbackProvider } from "../src/providers/fallback-provider";
import { OpenAICompatProvider } from "../src/providers/openai-compat";
import { ProfileFallbackProvider } from "../src/providers/profile-fallback-provider";
import {
  ProviderError,
  type CompletionRequest,
  type FetchLike,
} from "../src/providers/types";
import { loadVault, Vault } from "../src/vault";

const req: CompletionRequest = { model: "m", messages: [{ role: "user", content: "oi" }] };

const okJson = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const completion = {
  choices: [{ message: { content: "ok" } }],
  usage: { prompt_tokens: 1, completion_tokens: 1 },
};

const rateLimited = () => okJson({ error: { message: "rate" } }, 429);

const authzOf = (init?: RequestInit): string => new Headers(init?.headers).get("authorization") ?? "";

const plainBackend = { scheme: "plain" as const, protect: (s: string) => s, unprotect: (s: string) => s };

/**
 * Prospective PL-3 module (created in Task 3 Step 4). While it is absent the
 * import rejects with "Cannot find module '../src/providers/attempt'" — the
 * expected module-missing RED; the same diagnostic is the only accepted
 * typecheck error.
 */
interface AttemptGuard {
  capture(input: {
    ref: string;
    quotaDomain?: string;
    read: () => { value: string; revision?: string };
  }): unknown;
}
interface AttemptApi {
  TurnCredentialGuard: new () => AttemptGuard;
  CredentialChangedError: new (message: string) => ProviderError & { code: string };
}
const attemptApi = (): Promise<AttemptApi> =>
  import("../src/providers/attempt") as unknown as Promise<AttemptApi>;

const jwt = (payload: object): string =>
  ["e30", Buffer.from(JSON.stringify(payload)).toString("base64url"), "sig"].join(".");

const codexSse = (): Response =>
  new Response(
    'data: {"type":"response.completed","response":{"usage":{"input_tokens":1,"output_tokens":1}}}\n\ndata: [DONE]\n\n',
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );

test("same-provider retries reuse their attempt", async () => {
  // (a) adapter-internal retries: the env changes during the backoff, but
  // every fetch of the attempt sees the frozen endpoint + credential.
  const env: Record<string, string | undefined> = { KEY_A: "k-one" };
  const seenInternal: Array<[string, string]> = [];
  let internalCalls = 0;
  const internalFetch: FetchLike = async (url, init) => {
    internalCalls++;
    seenInternal.push([url, authzOf(init)]);
    if (internalCalls <= 2) return rateLimited();
    return okJson(completion);
  };
  const adapter = new OpenAICompatProvider({
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: env.KEY_A,
    fetchFn: internalFetch,
    retry: { maxAttempts: 3, windowMs: 60_000 },
    sleepFn: async () => {
      env.KEY_A = "k-two"; // mutation during backoff
    },
  });
  expect((await adapter.complete(req)).content).toBe("ok");
  expect(internalCalls).toBe(3);
  for (const pair of seenInternal) {
    expect(pair).toEqual(["http://127.0.0.1:9/v1/chat/completions", "Bearer k-one"]);
  }

  // (b) same logical call: the vault rotates during the backoff; the
  // destination is captured once and every retry reuses endpoint + credential.
  const vdir = mkdtempSync(join(tmpdir(), "astro-attempt-c6-"));
  const vpath = join(vdir, "vault.json");
  const vault = new Vault(vpath, plainBackend);
  const pub = vault.create({ providerId: "a", label: "c6", secret: "vault-one" });
  const ref = `vault:${pub.id}`;
  let creates = 0;
  const seenC6: Array<[string, string]> = [];
  let c6Calls = 0;
  const fb = new FallbackProvider({
    providers: [
      {
        name: "a",
        priority: 1,
        credentialRef: ref,
        create: () => {
          creates++;
          return new OpenAICompatProvider({
            baseUrl: "http://127.0.0.1:9/v1",
            apiKey: resolveCredentialValue(ref, {}, vault) ?? "",
            fetchFn: async (url, init) => {
              c6Calls++;
              seenC6.push([url, authzOf(init)]);
              if (c6Calls === 1) {
                vault.rotate(pub.id, "vault-two"); // credential changes during backoff
                return rateLimited();
              }
              if (c6Calls === 2) return rateLimited();
              return okJson(completion);
            },
            retry: { maxAttempts: 3, windowMs: 60_000 },
          });
        },
      },
    ],
    maxRetries: 2,
    retryBackoffMs: 1,
  });
  expect((await fb.complete(req)).provider).toBe("a");
  expect(creates).toBe(1); // one capture per destination for the whole logical call
  expect(c6Calls).toBe(3); // every retry of the same logical call reuses the captured adapter
  for (const pair of seenC6) {
    expect(pair).toEqual(["http://127.0.0.1:9/v1/chat/completions", "Bearer vault-one"]);
  }

  // (c) the turn guard reuses the capture for the same ref + quota domain.
  const { TurnCredentialGuard } = await attemptApi();
  const guard = new TurnCredentialGuard();
  const read = () => ({ value: "vault-two", revision: undefined });
  const first = guard.capture({ ref, quotaDomain: "default", read });
  expect(guard.capture({ ref, quotaDomain: "default", read })).toBe(first);
});

test("later logical calls reject credential changes", async () => {
  // env-backed ref: a later logical call of the same turn must fail before
  // fetch with credential_changed/auth; it never silently adopts the new value.
  const env: Record<string, string | undefined> = { KEY_A: "k-one" };
  const authz: string[] = [];
  let fetches = 0;
  const fb = new FallbackProvider({
    providers: [
      {
        name: "a",
        priority: 1,
        credentialRef: "KEY_A",
        create: () =>
          new OpenAICompatProvider({
            baseUrl: "http://127.0.0.1:9/v1",
            apiKey: env.KEY_A ?? "",
            fetchFn: async (_url, init) => {
              fetches++;
              authz.push(authzOf(init));
              return okJson(completion);
            },
            retry: { maxAttempts: 1 },
          }),
      },
    ],
    maxRetries: 0,
    retryBackoffMs: 1,
  });
  await fb.complete(req);
  expect(fetches).toBe(1);
  expect(authz).toEqual(["Bearer k-one"]);

  env.KEY_A = "k-two"; // credential changes mid-turn
  const err = (await fb.complete(req).then(() => null, (e) => e)) as ProviderError | null;
  expect(err).toBeInstanceOf(ProviderError);
  expect(err?.errClass).toBe("auth");
  expect((err as { code?: string } | null)?.code).toBe("credential_changed");
  expect(fetches).toBe(1); // rejected before any fetch
  expect(authz).toEqual(["Bearer k-one"]);

  // vault-backed ref: the persisted credential and the internal entry carry an
  // opaque random revision; the public DTO omits secret and revision; a
  // mid-turn rotation is a changed revision and rejects before fetch.
  const vdir = mkdtempSync(join(tmpdir(), "astro-attempt-rev-"));
  const vpath = join(vdir, "vault.json");
  const vault = new Vault(vpath, plainBackend);
  const pub = vault.create({ providerId: "a", label: "turn", secret: "vault-one" });
  const ref = `vault:${pub.id}`;
  const persisted = loadVault(vpath).credentials.find((c) => c.id === pub.id);
  expect(typeof (persisted as { revision?: unknown } | undefined)?.revision).toBe("string");
  expect(pub).not.toHaveProperty("secret");
  expect(pub).not.toHaveProperty("revision");
  expect(typeof (vault.resolve("a") as { revision?: unknown } | undefined)?.revision).toBe("string");

  let vaultFetches = 0;
  const fbV = new FallbackProvider({
    providers: [
      {
        name: "a",
        priority: 1,
        credentialRef: ref,
        create: () =>
          new OpenAICompatProvider({
            baseUrl: "http://127.0.0.1:9/v1",
            apiKey: resolveCredentialValue(ref, {}, vault) ?? "",
            fetchFn: async () => {
              vaultFetches++;
              return okJson(completion);
            },
            retry: { maxAttempts: 1 },
          }),
      },
    ],
    maxRetries: 0,
    retryBackoffMs: 1,
  });
  await fbV.complete(req);
  expect(vaultFetches).toBe(1);
  vault.rotate(pub.id, "vault-two"); // revision changes mid-turn
  const errV = (await fbV.complete(req).then(() => null, (e) => e)) as ProviderError | null;
  expect(errV).toBeInstanceOf(ProviderError);
  expect(errV?.errClass).toBe("auth");
  expect((errV as { code?: string } | null)?.code).toBe("credential_changed");
  expect(vaultFetches).toBe(1); // no fetch with the rotated credential

  // a new turn (fresh guard) accepts the complete new endpoint + credential pair.
  const { TurnCredentialGuard } = await attemptApi();
  const nextTurn = new TurnCredentialGuard();
  const fresh = nextTurn.capture({
    ref,
    quotaDomain: "default",
    read: () => ({ value: resolveCredentialValue(ref, {}, vault) ?? "" }),
  });
  expect(fresh).toBeDefined();
});

test("Codex cannot change account within a turn", async () => {
  const dir = mkdtempSync(join(tmpdir(), "astro-attempt-codex-"));
  const path = join(dir, "auth.json");
  const writeAuth = (accountId: string, exp: number): void =>
    writeFileSync(path, JSON.stringify({
      tokens: { access_token: jwt({ exp }), refresh_token: "r1", account_id: accountId },
    }));

  // (a) auth.json rewritten with another account mid-turn: the later logical
  // call rejects before fetch instead of adopting or ignoring the new account.
  writeAuth("acct_1", 4102444800);
  let responsesCalls = 0;
  const accounts: string[] = [];
  const fetchA: FetchLike = async (_url, init) => {
    responsesCalls++;
    accounts.push(new Headers(init?.headers).get("chatgpt-account-id") ?? "");
    return codexSse();
  };
  const p = new CodexOAuthProvider({ credentialsPath: path, fetchFn: fetchA });
  await p.complete(req);
  expect(responsesCalls).toBe(1);
  expect(accounts).toEqual(["acct_1"]);

  writeAuth("acct_2", 4102444800); // external file change mid-turn
  const errFile = (await p.complete(req).then(() => null, (e) => e)) as ProviderError | null;
  expect(errFile).toBeInstanceOf(ProviderError);
  expect(errFile?.errClass).toBe("auth");
  expect((errFile as { code?: string } | null)?.code).toBe("credential_changed");
  expect(responsesCalls).toBe(1); // no fetch after the change

  // (b) divergent refresh claim: the single existing refresh returns a token
  // whose account claim conflicts with the captured account → auth failure
  // before the request, at most one refresh, auth.json untouched.
  writeAuth("acct_1", 1); // expired → triggers the refresh
  const before = readFileSync(path, "utf8");
  let refreshCalls = 0;
  let responsesCallsB = 0;
  const fetchB: FetchLike = async (url) => {
    if (url.includes("/oauth/token")) {
      refreshCalls++;
      return Response.json({
        access_token: jwt({ exp: 4102444800, "https://api.openai.com/auth": { chatgpt_account_id: "acct_9" } }),
        refresh_token: "r2",
      });
    }
    responsesCallsB++;
    return codexSse();
  };
  const p2 = new CodexOAuthProvider({ credentialsPath: path, fetchFn: fetchB });
  const errRefresh = (await p2.complete(req).then(() => null, (e) => e)) as ProviderError | null;
  expect(errRefresh).toBeInstanceOf(ProviderError);
  expect(errRefresh?.errClass).toBe("auth");
  expect((errRefresh as { code?: string } | null)?.code).toBe("credential_changed");
  expect(responsesCallsB).toBe(0); // conflicting claim fails before the request
  expect(refreshCalls).toBe(1); // at most the existing single refresh
  expect(readFileSync(path, "utf8")).toBe(before); // auth.json stays read-only
});

test("profile fallback retains only its sticky route", async () => {
  const env: Record<string, string | undefined> = { KEY_B: "k-one" };
  const authz: string[] = [];
  let createsP1 = 0;
  let createsP2 = 0;
  let baseCalls = 0;
  const fb = new ProfileFallbackProvider({
    base: {
      complete: async () => {
        baseCalls++;
        return { content: "base", toolCalls: [], usage: { inputTokens: 0, outputTokens: 0 } };
      },
    },
    profiles: [
      {
        name: "p1",
        provider: "a",
        model: "m1",
        fallback: ["p2"],
        credentialRef: "KEY_A",
        create: () => {
          createsP1++;
          return { complete: async () => { throw new ProviderError("outage", "a fora"); } };
        },
      },
      {
        name: "p2",
        provider: "b",
        model: "m2",
        fallback: [],
        credentialRef: "KEY_B",
        create: () => {
          createsP2++;
          return new OpenAICompatProvider({
            baseUrl: "http://127.0.0.1:9/v1",
            apiKey: env.KEY_B ?? "",
            fetchFn: async (_url, init) => {
              authz.push(authzOf(init));
              return okJson(completion);
            },
            retry: { maxAttempts: 1 },
          });
        },
      },
    ],
  });
  const first = await fb.complete({ ...req, profile: "p1" });
  expect(first.provider).toBe("b");
  const second = await fb.complete({ ...req, profile: "p1" });
  expect(second.content).toBe("ok");
  expect(createsP1).toBe(1); // sticky route: the primary is not re-entered (A4)
  expect(createsP2).toBe(2); // but the adapter capture is fresh per logical call
  expect(authz).toEqual(["Bearer k-one", "Bearer k-one"]);
  expect(baseCalls).toBe(0);

  env.KEY_B = "k-two"; // credential of the sticky destination changes mid-turn
  const err = (await fb.complete({ ...req, profile: "p1" }).then(() => null, (e) => e)) as ProviderError | null;
  expect(err).toBeInstanceOf(ProviderError);
  expect(err?.errClass).toBe("auth");
  expect((err as { code?: string } | null)?.code).toBe("credential_changed");
  expect(createsP2).toBe(3); // capture happened at the sticky destination...
  expect(authz).toEqual(["Bearer k-one", "Bearer k-one"]); // ...and rejected before fetch
});

test("credential captures redact serialization", async () => {
  const { TurnCredentialGuard, CredentialChangedError } = await attemptApi();
  // Canaries built at runtime: no key-shaped literal enters the repo scan (I-03).
  const canary = ["canary", "-", "7f3a9c2b8d41"].join("");
  const rotated = ["canary", "-", "11aa22bb33cc"].join("");
  const guard = new TurnCredentialGuard();

  const cap = guard.capture({ ref: "KEY_A", quotaDomain: "default", read: () => ({ value: canary }) });
  // captured values are private/non-enumerable and redacted in JSON (I-03)
  expect(JSON.stringify(cap)).not.toContain(canary);
  expect(JSON.stringify(cap)).toContain("[REDACTED]");
  expect(Object.keys(cap as object)).not.toContain("value");
  // same ref + quota domain reuses the capture; a shared ref in another
  // quota domain is a distinct capture, not a false conflict
  expect(guard.capture({ ref: "KEY_A", quotaDomain: "default", read: () => ({ value: canary }) })).toBe(cap);
  const other = guard.capture({ ref: "KEY_A", quotaDomain: "other", read: () => ({ value: canary }) });
  expect(other).not.toBe(cap);
  // changed value on the same ref + domain → typed auth error, redacted message
  const err = await Promise.resolve()
    .then(() => guard.capture({ ref: "KEY_A", quotaDomain: "default", read: () => ({ value: rotated }) }))
    .catch((e) => e);
  expect(err).toBeInstanceOf(CredentialChangedError);
  expect((err as ProviderError).errClass).toBe("auth");
  expect((err as { code?: string }).code).toBe("credential_changed");
  expect(String((err as Error).message)).not.toContain(canary);
  expect(String((err as Error).message)).not.toContain(rotated);
  expect(JSON.stringify(err)).not.toContain(canary);

  // legacy vault entries (no revision on disk) load with a legacy marker; the
  // public DTO omits both secret and revision.
  const dir = mkdtempSync(join(tmpdir(), "astro-attempt-legacy-"));
  const vpath = join(dir, "vault.json");
  const legacySecret = ["legacy", "-", "canary-5e6f7a8b"].join("");
  writeFileSync(vpath, JSON.stringify({
    version: 1,
    credentials: [{
      id: "cred-legacy01",
      providerId: "a",
      label: "legacy",
      scheme: "plain",
      secret: legacySecret,
      createdAt: "2026-11-01T00:00:00.000Z",
      lastUsedAt: "2026-11-01T00:00:00.000Z",
      active: true,
    }],
  }));
  const vault = new Vault(vpath, plainBackend);
  expect((vault.resolve("a") as { revision?: unknown } | undefined)?.revision).toBe("legacy");
  expect(vault.list()[0]).not.toHaveProperty("secret");
  expect(vault.list()[0]).not.toHaveProperty("revision");
  expect(JSON.stringify(vault.list())).not.toContain(legacySecret);
});
