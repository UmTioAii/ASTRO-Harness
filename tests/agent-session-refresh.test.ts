import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentSession } from "../src/chat/agent-session";
import { resetDiscoveryCache } from "../src/providers/discovery";
import { testEnv } from "./setup";

const CONFIG = {
  providers: {
    nvidia: {
      kind: "openai-compat",
      baseUrl: "https://integrate.api.nvidia.com/v1",
      credentialRef: "NVIDIA_API_KEY",
    },
  },
  models: [{ provider: "nvidia", id: "existing", tags: ["writing-code"], context: 8192 }],
  agent: { model: "nvidia/existing", maxSteps: 2, tools: [] },
  paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
};

const completion = (): Response => Response.json({
  choices: [{ message: { content: "ok" } }],
  usage: { prompt_tokens: 1, completion_tokens: 1 },
});

function setup(discovery: () => Promise<Response>) {
  const cwd = mkdtempSync(join(tmpdir(), "astro-session-refresh-"));
  const configPath = join(cwd, "astro.config.json");
  writeFileSync(configPath, JSON.stringify(CONFIG));
  return {
    cwd,
    configPath,
    before: readFileSync(configPath, "utf8"),
    session: (extra: Record<string, unknown> = {}) => new AgentSession({
      configPath,
      cwd,
      env: testEnv({ NVIDIA_API_KEY: "test-key" }),
      fetchLike: async (url: string) => {
        if (String(url).endsWith("/models")) return discovery();
        throw new Error("network must not be reached");
      },
      ...extra,
    }),
  };
}

beforeEach(() => resetDiscoveryCache());

describe("AgentSession model discovery refresh (#921)", () => {
  test("refreshModels adds discovered ids with source and leaves the config untouched", async () => {
    const { session, configPath, before } = setup(async () => Response.json({
      data: [{ id: "extra-model", context_length: 4096 }],
    }));
    const chat = session();
    try {
      const result = await chat.refreshModels();
      expect(result).toEqual({ added: 1, errors: [] });

      const extra = chat.listModelInfo().find((model) => model.ref === "nvidia/extra-model");
      expect(extra).toMatchObject({ source: "discovered", context: 4096, tags: [] });

      const available = chat.listAvailableModels();
      const byRef = new Map(available.map((model) => [model.ref, model]));
      expect(byRef.get("nvidia/existing")?.source).toBe("config");
      expect(byRef.get("nvidia/nvidia/nemotron-3-ultra-550b-a55b")?.source).toBe("catalog");
      expect(byRef.get("nvidia/extra-model")?.source).toBe("discovered");
      expect(JSON.stringify(available)).not.toContain("test-key");
      expect(readFileSync(configPath, "utf8")).toBe(before);
    } finally {
      await chat.close();
    }
  });

  test("a discovered model survives the next turn and is still listed afterwards", async () => {
    const { session, configPath, before } = setup(async () => Response.json({
      data: [{ id: "extra-model", context_length: 4096 }],
    }));
    const chat = session();
    const bodies: Array<{ model?: string }> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")) as { model?: string });
      return completion();
    }) as typeof fetch;
    try {
      await chat.refreshModels();
      chat.setModel("nvidia/extra-model");
      const result = await chat.send("hi");
      expect(result.final).toBe("ok");
      expect(bodies[0]?.model).toBe("extra-model");
      expect(chat.listModelInfo().find((model) => model.ref === "nvidia/extra-model")?.source).toBe("discovered");
      expect(readFileSync(configPath, "utf8")).toBe(before);
    } finally {
      globalThis.fetch = originalFetch;
      await chat.close();
    }
  });

  test("a discovery failure is reported and keeps the config/catalog list", async () => {
    const { session } = setup(async () => new Response("denied", { status: 403 }));
    const chat = session();
    try {
      const result = await chat.refreshModels();
      expect(result).toMatchObject({ added: 0, errors: [{ provider: "nvidia", error: "discovery_unavailable" }] });
      const refs = chat.listAvailableModels().map((model) => model.ref);
      expect(refs).toContain("nvidia/existing");
      expect(refs).toContain("nvidia/nvidia/nemotron-3-ultra-550b-a55b");
    } finally {
      await chat.close();
    }
  });
});
