import { expect, test } from "bun:test";
import { validateConfig } from "../src/core/config";
import { testProvider } from "../src/health";
import { classifyProviderCheck, formatProviderCheck, providerHealth } from "../src/tui/health";

const config = validateConfig({
  providers: { p: { kind: "openai-compat", baseUrl: "https://p.example/v1", credentialRef: "KEY" } },
  models: [{ provider: "p", id: "m1", tags: ["writing-code"], context: 8192 }],
  agent: { model: "p/m1", maxSteps: 1, tools: [] },
  paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
});

test("classifica o check de health na taxonomia de erro do provider", () => {
  expect(classifyProviderCheck({ name: "provider:p", status: "ok", latencyMs: 5 })).toBeUndefined();
  expect(classifyProviderCheck({ name: "provider:p", status: "down", detail: "defina OPENAI_API_KEY no ambiente" })).toBe("auth");
  // #510: formato novo com provider e próximo passo continua auth
  expect(classifyProviderCheck({ name: "provider:p", status: "down", detail: 'defina OPENAI_API_KEY no ambiente (provider "openai") · exporte a variável no shell ou salve a credencial no cofre (astro providers vault-import; /provider na TUI)' })).toBe("auth");
  expect(classifyProviderCheck({ name: "provider:p", status: "down", detail: 'credencial de vault "vault:cred-12345678-abcd" ausente ou vazia · salve a credencial no cofre (/provider na TUI)' })).toBe("auth");
  expect(classifyProviderCheck({ name: "provider:p", status: "down", detail: "HTTP 401 em GET /models" })).toBe("auth");
  expect(classifyProviderCheck({ name: "provider:p", status: "down", detail: "HTTP 403 em GET /models" })).toBe("auth");
  expect(classifyProviderCheck({ name: "provider:p", status: "down", detail: "HTTP 402 em GET /models" })).toBe("hard_quota");
  expect(classifyProviderCheck({ name: "provider:p", status: "down", detail: "HTTP 429 em GET /models (insufficient_quota)" })).toBe("hard_quota");
  expect(classifyProviderCheck({ name: "provider:p", status: "down", detail: "HTTP 404 em GET /models" })).toBe("invalid_request");
  expect(classifyProviderCheck({ name: "provider:p", status: "down", detail: "HTTP 429 em GET /models" })).toBe("transient_rate_limit");
  expect(classifyProviderCheck({ name: "provider:p", status: "down", detail: "HTTP 500 em GET /models" })).toBe("outage");
  expect(classifyProviderCheck({ name: "provider:p", status: "down", detail: "timeout de 5000ms" })).toBe("outage");
  expect(classifyProviderCheck({ name: "provider:p", status: "down", detail: "Unable to connect" })).toBe("outage");
  expect(classifyProviderCheck({ name: "provider:p", status: "down", detail: "ENOENT: no such file" })).toBe("auth");
  // cofre (ADR-0019): ref citada no detail é problema de credencial, não de rede
  expect(classifyProviderCheck({ name: "provider:p", status: "down", detail: 'credencial de vault "vault:cred-12345678-abcd" não encontrada' })).toBe("auth");
  expect(classifyProviderCheck({ name: "provider:p", status: "down", detail: 'credencial "vault:cred-12345678-abcd": falha ao decifrar a credencial no cofre (DPAPI)' })).toBe("auth");
  expect(classifyProviderCheck({ name: "provider:p", status: "down", detail: 'credential "vault:cred-12345678-abcd": failed to decrypt the credential in the vault (DPAPI)' })).toBe("auth");
  // #749: credential-ref now emits English; both prefixes stay classified as auth
  expect(classifyProviderCheck({ name: "provider:p", status: "down", detail: 'set OPENAI_API_KEY in the environment (provider "openai") · export the variable in the shell or save the credential in the vault (astro providers vault-import; /provider in the TUI)' })).toBe("auth");
  expect(classifyProviderCheck({ name: "provider:p", status: "down", detail: "set the provider environment variable (name suppressed: it looks like a secret) · export the variable in the shell or save the credential in the vault" })).toBe("auth");
  expect(classifyProviderCheck({ name: "provider:p", status: "down", detail: 'vault credential "vault:cred-12345678-abcd" is missing or empty · save the credential in the vault (/provider in the TUI)' })).toBe("auth");
});

test("Codex credential findings are auth, not an outage", () => {
  const codex = (detail: string) => classifyProviderCheck({ name: "provider:codex", status: "down", detail });
  // the six messages src/health.ts and src/doctor.ts emit for a Codex grant
  expect(codex("the fallback file at C:\\x\\auth.json cannot be used; log in to Codex again")).toBe("auth");
  expect(codex("the vault grant at C:\\x\\vault.json cannot be read; log in again")).toBe("auth");
  expect(codex("more than one active vault grant (2) in C:\\x\\vault.json; remove one entry")).toBe("auth");
  expect(codex("vault unreadable at C:\\x\\vault.json; repair or remove it")).toBe("auth");
  // the divergence state is a doctor warn, never a health detail; the assertion only
  // records that the narrowed regex does not swallow it as a credential failure
  expect(codex("the vault grant is active; the fallback file holds a different account and is ignored")).not.toBe("auth");
  // a detail whose only signal is the relogin instruction stays auth
  expect(codex("the Codex refresh token was rejected; log in to Codex again")).toBe("auth");
  // Class fixed on purpose: the status code wins. This entry is unreachable in a
  // health check (a refresh error is a provider error) and the correct class for a
  // rejected refresh would be auth, so moving the Codex branch above the HTTP block
  // means updating this case deliberately.
  expect(codex("Codex credential refresh rejected (HTTP 400); log in to Codex again")).toBe("invalid_request");
  // the negatives that must stay where they are
  expect(codex("timeout de 5000ms")).toBe("outage");
  expect(codex("Unable to connect")).toBe("outage");
  expect(codex("HTTP 500 em GET /models")).toBe("outage");
  // the reasoning-off rejection is a request problem, never a credential one
  expect(codex('model "gpt-5.5" cannot be used with reasoning disabled (it rejects none)')).not.toBe("auth");
});

test("probe real distingue quota esgotada de rate limit e timeout", async () => {
  const quota = await testProvider(config, "p", { KEY: "k" }, {
    timeoutMs: 100,
    fetchLike: (async () => new Response(JSON.stringify({ error: { code: "insufficient_quota" } }), { status: 429 })) as unknown as typeof fetch,
  });
  expect(classifyProviderCheck(quota)).toBe("hard_quota");

  const rate = await testProvider(config, "p", { KEY: "k" }, {
    timeoutMs: 100,
    fetchLike: (async () => new Response("{}", { status: 429 })) as unknown as typeof fetch,
  });
  expect(classifyProviderCheck(rate)).toBe("transient_rate_limit");

  const timeout = await testProvider(config, "p", { KEY: "k" }, {
    timeoutMs: 100,
    fetchLike: (async () => { throw new Error("The operation was aborted"); }) as unknown as typeof fetch,
  });
  expect(classifyProviderCheck(timeout)).toBe("outage");
});

test("providerHealth usa o check do provider ativo e trata plugin como n/d", () => {
  const report = {
    status: "degraded" as const,
    checks: [
      { name: "provider:p", status: "ok" as const, latencyMs: 5 },
      { name: "provider:q", status: "down" as const, detail: "HTTP 401 em GET /models" },
      { name: "provider:plugin", status: "ok" as const, detail: 'kind "plugin" from a plugin; no automatic check' },
    ],
  };
  expect(providerHealth(report, "p")).toBe("ok");
  expect(providerHealth(report, "q")).toBe("down");
  expect(providerHealth(report, "plugin")).toBeUndefined();
  expect(providerHealth(report, "ghost")).toBeUndefined();
});

test("formatProviderCheck redige credencial e remove controle/escape", () => {
  const text = formatProviderCheck({
    name: "provider:p",
    status: "down",
    detail: "Authorization: Bearer sk-live-do-not-store-123456\n\u001b[31m\u009b\u202ekey=abc",
  });
  expect(text).not.toContain("sk-live");
  expect(text).not.toContain("\n");
  expect(text).not.toContain("\u001b");
  expect(text).not.toContain("\u009b");
  expect(text).not.toContain("\u202e");
  expect(text).toContain("down (auth)");
});
