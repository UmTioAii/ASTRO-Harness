import { beforeEach, describe, expect, test } from "bun:test";
import {
  DISCOVERY_TTL_MS,
  discoverProviderModels,
  discoveryCacheSize,
  resetDiscoveryCache,
} from "../src/providers/discovery";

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
      models: [{ id: "a", context: 8000 }, { id: "b", context: 32000 }, { id: "c", context: 128000 }],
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

    expect(result).toEqual({ provider: "p", models: [], source: "local", error: "discovery_invalid" });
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

    expect(result).toEqual({ provider: "plugin", models: [], source: "local", error: "discovery_invalid" });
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

describe("provider discovery hardening (#931)", () => {
  test("a rotated credential does not reuse the previous cache entry", async () => {
    let calls = 0;
    const fetchFn = async () => {
      calls++;
      return Response.json({ data: [{ id: `model-${calls}` }] });
    };

    await discoverProviderModels("p", openai, { fetchFn, apiKey: "key-a" });
    const rotated = await discoverProviderModels("p", openai, { fetchFn, apiKey: "key-b" });
    const backToA = await discoverProviderModels("p", openai, { fetchFn, apiKey: "key-a" });

    expect(calls).toBe(2);
    expect(rotated.source).toBe("network");
    expect(rotated.models.map((model) => model.id)).toEqual(["model-2"]);
    expect(backToA.source).toBe("cache");
    expect(backToA.models.map((model) => model.id)).toEqual(["model-1"]);
  });

  test("a changed tenant header does not reuse the previous cache entry", async () => {
    let calls = 0;
    const fetchFn = async () => {
      calls++;
      return Response.json({ data: [{ id: `model-${calls}` }] });
    };

    await discoverProviderModels("p", { ...openai, headers: { "x-tenant": "a" } }, { fetchFn });
    const other = await discoverProviderModels("p", { ...openai, headers: { "x-tenant": "b" } }, { fetchFn });

    expect(calls).toBe(2);
    expect(other.models.map((model) => model.id)).toEqual(["model-2"]);
  });

  test("a baseUrl that already ends in /models is not doubled", async () => {
    const urls: string[] = [];
    const result = await discoverProviderModels("p", { kind: "openai-compat", baseUrl: "https://provider.example/v1/models" }, {
      fetchFn: async (url) => {
        urls.push(String(url));
        return Response.json({ data: [{ id: "a" }] });
      },
    });

    expect(urls).toEqual(["https://provider.example/v1/models"]);
    expect(result.error).toBeUndefined();
  });

  test("a trailing slash and /models both normalise to the same endpoint", async () => {
    const urls: string[] = [];
    const fetchFn = async (url: string | URL | Request) => {
      urls.push(String(url));
      return Response.json({ data: [] });
    };

    await discoverProviderModels("a", { kind: "openai-compat", baseUrl: "https://provider.example/v1/" }, { fetchFn });
    await discoverProviderModels("b", { kind: "openai-compat", baseUrl: "https://provider.example/v1/models/" }, { fetchFn });

    expect(urls).toEqual(["https://provider.example/v1/models", "https://provider.example/v1/models"]);
  });

  test("the same provider reaches one endpoint for /v1 and /v1/models", async () => {
    let calls = 0;
    const urls: string[] = [];
    const fetchFn = async (url: string | URL | Request) => {
      calls++;
      urls.push(String(url));
      return Response.json({ data: [{ id: "a" }] });
    };

    await discoverProviderModels("p", { kind: "openai-compat", baseUrl: "https://provider.example/v1" }, { fetchFn });
    const second = await discoverProviderModels(
      "p",
      { kind: "openai-compat", baseUrl: "https://provider.example/v1/models" },
      { fetchFn },
    );

    expect(calls).toBe(1);
    expect(second.source).toBe("cache");
    expect(urls).toEqual(["https://provider.example/v1/models"]);
  });

  test("a body timeout cancels the response body", async () => {
    let cancelled = false;
    const body = new ReadableStream({
      start() {
        // Never enqueues: the read hangs until the deadline cancels it.
      },
      cancel() {
        cancelled = true;
      },
    });

    const result = await discoverProviderModels("p", openai, {
      timeoutMs: 10,
      fetchFn: async () => new Response(body, { status: 200 }),
    });

    expect(result.error).toBe("discovery_timeout");
    expect(cancelled).toBe(true);
  });

  test("a local failure is marked local, never network", async () => {
    let called = false;
    const fetchFn = async () => {
      called = true;
      return Response.json({ data: [] });
    };

    const noUrl = await discoverProviderModels("p", { kind: "openai-compat" }, { fetchFn });
    const unknownKind = await discoverProviderModels("plugin", { kind: "plugin-provider" }, { fetchFn });

    expect(noUrl).toEqual({ provider: "p", models: [], source: "local", error: "discovery_invalid" });
    expect(unknownKind).toEqual({ provider: "plugin", models: [], source: "local", error: "discovery_invalid" });
    expect(called).toBe(false);
  });

  test("the cache hands out copies, so a caller cannot mutate the entry", async () => {
    const fetchFn = async () => Response.json({ data: [{ id: "model-a", context_length: 8000 }] });

    const first = await discoverProviderModels("p", openai, { fetchFn });
    first.models[0]!.id = "mutated";
    first.models[0]!.context = 1;
    first.models.push({ id: "extra" });

    const cached = await discoverProviderModels("p", openai, { fetchFn });
    expect(cached.source).toBe("cache");
    expect(cached.models).toEqual([{ id: "model-a", context: 8000 }]);
  });

  test("sorts and dedups before the cap, so the cap keeps the lowest ids", async () => {
    const data = Array.from({ length: 1_005 }, (_, index) => ({
      id: `m-${String(1_005 - index).padStart(4, "0")}`,
    }));

    const result = await discoverProviderModels("p", openai, {
      fetchFn: async () => Response.json({ data }),
    });

    expect(result.models).toHaveLength(1_000);
    expect(result.models[0]?.id).toBe("m-0001");
    expect(result.models.at(-1)?.id).toBe("m-1000");
  });

  test("backfills context from a later duplicate", async () => {
    const result = await discoverProviderModels("p", openai, {
      fetchFn: async () => Response.json({ data: [{ id: "a" }, { id: "a", context_length: 64_000 }] }),
    });

    expect(result.models).toEqual([{ id: "a", context: 64_000 }]);
  });

  test("a credential with a control character fails closed without echoing it", async () => {
    const result = await discoverProviderModels("p", openai, {
      apiKey: "sk-abc\ndef",
      fetchFn: async () => Response.json({ data: [{ id: "a" }] }),
    });

    expect(result).toEqual({ provider: "p", models: [], source: "local", error: "discovery_invalid" });
    expect(JSON.stringify(result)).not.toContain("sk-abc");
  });

  test("a configured header with a control character fails closed without echoing it", async () => {
    const result = await discoverProviderModels(
      "p",
      { ...openai, headers: { "x-tenant": "bad\nvalue" } },
      { fetchFn: async () => Response.json({ data: [{ id: "a" }] }) },
    );

    expect(result).toEqual({ provider: "p", models: [], source: "local", error: "discovery_invalid" });
    expect(JSON.stringify(result)).not.toContain("bad");
  });

  test("a credential with a line separator fails closed without echoing it", async () => {
    const result = await discoverProviderModels("p", openai, {
      apiKey: "sk-abc\u2028def",
      fetchFn: async () => Response.json({ data: [{ id: "a" }] }),
    });

    expect(result).toEqual({ provider: "p", models: [], source: "local", error: "discovery_invalid" });
    expect(JSON.stringify(result)).not.toContain("sk-abc");
  });

  test("an invalid header name fails closed without echoing it", async () => {
    const result = await discoverProviderModels(
      "p",
      { ...openai, headers: { "sk-live-AbC/1=2": "x" } },
      { fetchFn: async () => Response.json({ data: [{ id: "a" }] }) },
    );

    expect(result).toEqual({ provider: "p", models: [], source: "local", error: "discovery_invalid" });
    expect(JSON.stringify(result)).not.toContain("sk-live");
  });

  test("a non-OK body whose cancel never settles still respects the deadline", async () => {
    const body = new ReadableStream({
      start() {},
      cancel() {
        return new Promise<void>(() => undefined);
      },
    });

    const started = Date.now();
    const result = await discoverProviderModels("p", openai, {
      timeoutMs: 20,
      fetchFn: async () => new Response(body, { status: 500 }),
    });

    expect(result.error).toBe("discovery_unavailable");
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  test("a non-OK response cancels its body", async () => {
    let cancelled = false;
    const body = new ReadableStream({
      start() {},
      cancel() {
        cancelled = true;
      },
    });

    const result = await discoverProviderModels("p", openai, {
      fetchFn: async () => new Response(body, { status: 500 }),
    });

    expect(result.error).toBe("discovery_unavailable");
    expect(cancelled).toBe(true);
  });

  test("an authorization supplied as a header partitions the cache", async () => {
    let calls = 0;
    const fetchFn = async () => {
      calls++;
      return Response.json({ data: [{ id: `model-${calls}` }] });
    };

    await discoverProviderModels("p", { ...openai, headers: { authorization: "Bearer one" } }, { fetchFn });
    const other = await discoverProviderModels("p", { ...openai, headers: { authorization: "Bearer two" } }, { fetchFn });

    expect(calls).toBe(2);
    expect(other.models.map((model) => model.id)).toEqual(["model-2"]);
  });

  test("a backward clock jump does not keep a stale entry alive", async () => {
    let calls = 0;
    let now = 1_000_000;
    const fetchFn = async () => {
      calls++;
      return Response.json({ data: [{ id: `model-${calls}` }] });
    };

    await discoverProviderModels("p", openai, { fetchFn, now: () => now });
    now -= 60 * 60_000;
    const afterJump = await discoverProviderModels("p", openai, { fetchFn, now: () => now });

    expect(calls).toBe(2);
    expect(afterJump.source).toBe("network");
    expect(afterJump.models.map((model) => model.id)).toEqual(["model-2"]);
  });
});

describe("provider discovery cache lifecycle (#955)", () => {
  test("an expired entry is pruned on the next write", async () => {
    const fetchFn = async () => Response.json({ data: [{ id: "model" }] });
    await discoverProviderModels("p", openai, { apiKey: "token-a", now: () => 0, fetchFn });
    expect(discoveryCacheSize()).toBe(1);

    // A rotated credential is a different cache key; the stale one must not pile up.
    await discoverProviderModels("p", openai, {
      apiKey: "token-b",
      now: () => DISCOVERY_TTL_MS + 1,
      fetchFn,
    });
    expect(discoveryCacheSize()).toBe(1);
  });
});
