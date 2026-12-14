import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";

import { join } from "node:path";
import { assertCodexCredentialsPath, readCodexAuth, refreshCodexTokens } from "../src/providers/codex-auth";
import { makeTmpDir } from "./tmp";

const dir = () => makeTmpDir("astro-codex-");
const jwt = (payload: object) =>
  ["e30", Buffer.from(JSON.stringify(payload)).toString("base64url"), "sig"].join(".");

test("lê auth.json e extrai tokens/expiração", () => {
  const path = join(dir(), "auth.json");
  writeFileSync(path, JSON.stringify({
    auth_mode: "chatgpt",
    tokens: { id_token: jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_1" } }), access_token: jwt({ exp: 4102444800 }), refresh_token: "r1" },
  }));
  const t = readCodexAuth(path);
  expect(t.accessToken.split(".")).toHaveLength(3);
  expect(t.refreshToken).toBe("r1");
  expect(t.accountId).toBe("acct_1");
  expect(t.expiresAt).toBe(4102444800);
});

test("auth ausente → erro claro sem conteúdo", () => {
  expect(() => readCodexAuth(join(dir(), "nope.json"))).toThrow(/auth\.json|credentials/i);
});

test("refresh renova em memória", async () => {
  const fetchFn = async (_url: string, init?: RequestInit) => {
    expect(String(init?.body)).toContain("grant_type=refresh_token");
    return Response.json({ access_token: jwt({ exp: 4102444800 }), refresh_token: "r2", expires_in: 3600 });
  };
  const t = await refreshCodexTokens({ accessToken: jwt({ exp: 1 }), refreshToken: "r1", accountId: "a", expiresAt: 1 }, fetchFn);
  expect(t.refreshToken).toBe("r2");
  expect(t.expiresAt).toBeGreaterThan(4_000_000_000);
});

test("refresh envia client_id e content-type de formulário", async () => {
  let seen: RequestInit | undefined;
  const fetchFn = async (_url: string, init?: RequestInit) => {
    seen = init;
    return Response.json({ access_token: jwt({ exp: 4102444800 }), refresh_token: "r2" });
  };
  await refreshCodexTokens(
    { accessToken: jwt({ exp: 1 }), refreshToken: "r1", accountId: "a", expiresAt: 1 },
    fetchFn,
  );
  expect(new Headers(seen?.headers).get("content-type")).toBe("application/x-www-form-urlencoded");
  const body = String(seen?.body);
  expect(body).toContain("client_id=app_EMoamEEZ73f0CkXaXp7hrann");
  expect(body).toContain("refresh_token=r1");
});

test("assertCodexCredentialsPath does not echo a non-displayable declared path", () => {
  const target = join(dir(), "adir");
  mkdirSync(target);
  // Backslashes are outside the displayable reference charset, so the declared
  // string must be suppressed exactly like credential paths are in `displayRef`.
  const declared = "C:\\Users\\daniel\\.codex\\auth.json";
  const error = (() => {
    try {
      assertCodexCredentialsPath(target, declared);
    } catch (caught) {
      return caught as Error;
    }
    return undefined;
  })();
  expect(error).toBeDefined();
  expect(error?.message).toMatch(/not a regular file/);
  expect(error?.message).not.toContain(declared);
});

test("assertCodexCredentialsPath keeps naming a displayable declared path", () => {
  const target = join(dir(), "adir");
  mkdirSync(target);
  const error = (() => {
    try {
      assertCodexCredentialsPath(target, "auth.json");
    } catch (caught) {
      return caught as Error;
    }
    return undefined;
  })();
  expect(error?.message).toContain('"auth.json"');
});
