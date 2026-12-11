import { beforeEach, describe, expect, test } from "bun:test";
import { discoverProviderModels, resetDiscoveryCache } from "../src/providers/discovery";

const openai = { kind: "openai-compat", baseUrl: "https://provider.example/v1" } as const;

beforeEach(() => resetDiscoveryCache());

describe("provider model discovery (#921)", () => {
  test("reads the OpenAI-compatible model list and its context when present", async () => {
    const calls: Array<{ url: string; authorization: string | null }> = [];
    const result = await discoverProviderModels("p", openai, {
      apiKey: "secret-key",
      fetchFn: async (url, init) => {
        calls.push({ url: String(url), authorization: new Headers(init?.headers).get("authorization") });
        return Response.json({ data: [{ id: "model-a", context_length: 128000 }, { id: "model-b" }] });
      },
    });

    expect(result).toEqual({
      provider: "p",
      source: "network",
      models: [{ id: "model-a", context: 128000 }, { id: "model-b" }],
    });
    expect(calls).toEqual([{ url: "https://provider.example/v1/models", authorization: "Bearer secret-key" }]);
  });

  test("accepts models[], dedups, sorts and keeps the reported context", async () => {
    const result = await discoverProviderModels("p", openai, {
      fetchFn: async () => Response.json({
        models: [
          { id: "b", context: 32000 },
          { id: "a" },
          { id: "a", context_length: 8000 },
          { id: 7 },
          { id: "c", context_length: 128000 },
        ],
      }),
    });

    expect(result).toEqual({
      provider: "p",
      source: "network",
      models: [{ id: "a" }, { id: "b", context: 32000 }, { id: "c", context: 128000 }],
    });
  });

  test("caps the discovered list", async () => {
    const data = Array.from({ length: 1_005 }, (_, index) => ({ id: `model-${String(index).padStart(4, "0")}` }));
    const result = await discoverProviderModels("p", openai, {
      fetchFn: async () => Response.json({ data }),
    });

    expect(result.models).toHaveLength(1_000);
    expect(result.models[0]?.id).toBe("model-0000");
    expect(result.models.at(-1)?.id).toBe("model-0999");
  });

  test("forwards configured headers and sends no credential when none is given", async () => {
    let seen: Headers | undefined;
    await discoverProviderModels("p", { ...openai, headers: { "x-title": "astro" } }, {
      fetchFn: async (_url, init) => {
        seen = new Headers(init?.headers);
        return Response.json({ data: [] });
      },
    });

    expect(seen?.get("authorization")).toBeNull();
    expect(seen?.get("x-title")).toBe("astro");
  });

  test("serves a second call from the cache and refetches after the TTL", async () => {
    let calls = 0;
    let now = 1_000;
    const fetchFn = async () => {
      calls++;
      return Response.json({ data: [{ id: "model-a" }] });
    };

    await discoverProviderModels("p", openai, { fetchFn, now: () => now });
    now += 4 * 60_000;
    const cached = await discoverProviderModels("p", openai, { fetchFn, now: () => now });
    now += 2 * 60_000;
    const refreshed = await discoverProviderModels("p", openai, { fetchFn, now: () => now });

    expect(calls).toBe(2);
    expect(cached.source).toBe("cache");
    expect(cached.models.map((model) => model.id)).toEqual(["model-a"]);
    expect(refreshed.source).toBe("network");
  });

  test("times out even when the fetch ignores the abort signal, without leaking the credential", async () => {
    const result = await discoverProviderModels("p", openai, {
      apiKey: "super-secret",
      timeoutMs: 10,
      fetchFn: () => new Promise<Response>(() => {}),
    });

    expect(result).toEqual({ provider: "p", models: [], source: "network", error: "discovery_timeout" });
    expect(JSON.stringify(result)).not.toContain("super-secret");
  });

  test("times out while reading the body, not only while waiting for headers", async () => {
    const result = await discoverProviderModels("p", openai, {
      timeoutMs: 10,
      fetchFn: async () => new Response(new ReadableStream({ start() {} }), { status: 200 }),
    });

    expect(result).toEqual({ provider: "p", models: [], source: "network", error: "discovery_timeout" });
  });

  test("a non-OK response becomes a typed failure, never a raw body or secret", async () => {
    const result = await discoverProviderModels("p", openai, {
      apiKey: "super-secret",
      fetchFn: async () => new Response("denied super-secret", { status: 403 }),
    });

    expect(result).toEqual({ provider: "p", models: [], source: "network", error: "discovery_unavailable" });
    expect(JSON.stringify(result)).not.toContain("super-secret");
    expect(JSON.stringify(result)).not.toContain("denied");
  });

  test("an unparseable body is discovery_invalid", async () => {
    const result = await discoverProviderModels("p", openai, {
      fetchFn: async () => new Response("not json", { status: 200 }),
    });

    expect(result).toEqual({ provider: "p", models: [], source: "network", error: "discovery_invalid" });
  });

  test("an openai-compatible provider without a base URL fails closed", async () => {
    const result = await discoverProviderModels("p", { kind: "openai-compat" });

    expect(result).toEqual({ provider: "p", models: [], source: "network", error: "discovery_invalid" });
  });

  test("codex uses the curated list and never touches the network", async () => {
    let called = false;
    const result = await discoverProviderModels("codex", { kind: "codex-oauth" }, {
      fetchFn: async () => {
        called = true;
        throw new Error("network must not be reached");
      },
    });

    expect(called).toBe(false);
    expect(result.source).toBe("catalog");
    expect(result.models.map((model) => model.id)).toContain("gpt-6.2-astra");
  });
});

  test("an unknown provider kind does not impersonate codex", async () => {
    let called = false;
    const result = await discoverProviderModels("plugin", { kind: "plugin-provider" }, {
      fetchFn: async () => {
        called = true;
        return Response.json({ data: [{ id: "x" }] });
      },
    });

    expect(result).toEqual({ provider: "plugin", models: [], source: "network", error: "discovery_invalid" });
    expect(called).toBe(false);
  });

  test("skips ids with control characters or an implausible length (#934)", async () => {
    const result = await discoverProviderModels("p", openai, {
      fetchFn: async () => Response.json({
        data: [
          { id: "ok-model" },
          { id: "evil\u001b]0;x\u0007" },
          { id: "line\nbreak" },
          { id: "x".repeat(500) },
          { id: "ok-2" },
        ],
      }),
    });

    expect(result.models.map((model) => model.id)).toEqual(["ok-2", "ok-model"]);
  });
