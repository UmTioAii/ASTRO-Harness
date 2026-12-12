/**
 * ADR-0043 (#963): login writes the ASTRO grant to the vault and leaves the
 * Codex CLI file byte-identical.
 */
import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { AgentSession } from "../src/chat/agent-session";
import { readCodexVault } from "../src/providers/codex-vault";
import { Vault } from "../src/vault";
import { vaultPath } from "../src/vault";
import { makeTmpDir } from "./tmp";

const jwt = (payload: object) =>
  ["e30", Buffer.from(JSON.stringify(payload)).toString("base64url"), "sig"].join(".");

/** Device flow that authorizes on the first poll, so the test does not sleep. */
function loginFetch(): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/api/accounts/deviceauth/usercode")) {
      return Response.json({ device_auth_id: "dev-1", user_code: "ABCD-1234", interval: "1" });
    }
    if (url.endsWith("/api/accounts/deviceauth/token")) {
      return Response.json({ authorization_code: "auth-code", code_verifier: "verifier" });
    }
    if (url.endsWith("/oauth/token")) {
      return Response.json({
        access_token: jwt({ exp: Math.floor(Date.now() / 1000) + 3600 }),
        refresh_token: "refresh-token",
        id_token: jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-1" } }),
        expires_in: 3600,
      });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
}

test("login stores the grant in the vault and leaves the CLI file untouched", async () => {
  const cwd = makeTmpDir("astro-codex-login-cwd-");
  const home = makeTmpDir("astro-codex-login-home-");
  const authPath = join(makeTmpDir("astro-codex-login-auth-"), "auth.json");
  const cliContent = '{"tokens":{"access_token":"cli-owned"}}\n';
  writeFileSync(authPath, cliContent, "utf8");
  const configPath = join(cwd, "astro.config.json");
  writeFileSync(configPath, JSON.stringify({
    providers: { c: { kind: "codex-oauth", credentialsPath: authPath } },
    models: [{ provider: "c", id: "gpt-5.5", tags: ["writing-code"], context: 8192 }],
    agent: { model: "c/gpt-5.5", maxSteps: 1, tools: [] },
    paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
  }));

  const env = { ASTRO_HOME: home };
  const session = new AgentSession({ configPath, cwd, env, fetchLike: loginFetch() });
  try {
    const start = await session.loginCodex("c");
    const tokens = await start.done;

    const stored = readCodexVault(new Vault(vaultPath(env)), "acct-1");
    expect(stored?.tokens.accessToken).toBe(tokens.accessToken);
    expect(stored?.tokens.refreshToken).toBe("refresh-token");
    expect(readFileSync(authPath, "utf8")).toBe(cliContent);
  } finally {
    session.close();
  }
});
