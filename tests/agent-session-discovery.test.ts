import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentSession } from "../src/chat/agent-session";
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

function completion(): Response {
  return Response.json({
    choices: [{ message: { content: "ok" } }],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  });
}

function setup(config: Record<string, unknown> = CONFIG) {
  const cwd = mkdtempSync(join(tmpdir(), "astro-session-discovery-"));
  const configPath = join(cwd, "astro.config.json");
  writeFileSync(configPath, JSON.stringify(config));
  return {
    cwd,
    configPath,
    before: readFileSync(configPath, "utf8"),
    session: () => new AgentSession({
      configPath,
      cwd,
      env: testEnv({ NVIDIA_API_KEY: "test-key" }),
    }),
  };
}

describe("AgentSession available models (#921)", () => {
  test("hydrates the curated catalog for a configured provider without a config write", async () => {
    const { session, configPath, before } = setup();
    const chat = session();
    try {
      const info = chat.listModelInfo();
      const ids = info.map((model) => model.ref);
      expect(ids).toContain("nvidia/existing");
      expect(ids).toContain("nvidia/nvidia/nemotron-3-ultra-550b-a55b");
      expect(ids).toContain("nvidia/moonshotai/kimi-k3.1-pro");
      expect(info.find((model) => model.ref === "nvidia/moonshotai/kimi-k3.1-pro")?.source).toBe("catalog");

      expect(chat.setModel("nvidia/moonshotai/kimi-k3.1-pro")).toBe("nvidia/moonshotai/kimi-k3.1-pro");
      expect(chat.modelName()).toBe("nvidia/moonshotai/kimi-k3.1-pro");
      expect(readFileSync(configPath, "utf8")).toBe(before);
    } finally {
      await chat.close();
    }
  });

  test("a catalog model survives the next turn and is still listed afterwards", async () => {
    const { session, configPath, before } = setup();
    const chat = session();
    const bodies: Array<{ model?: string }> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")) as { model?: string });
      return completion();
    }) as typeof fetch;
    try {
      chat.setModel("nvidia/moonshotai/kimi-k3.1-pro");
      const result = await chat.send("hi");
      expect(result.final).toBe("ok");
      expect(bodies[0]?.model).toBe("moonshotai/kimi-k3.1-pro");
      expect(chat.listModelInfo().filter((model) => model.source === "catalog")).toHaveLength(10);
      expect(readFileSync(configPath, "utf8")).toBe(before);
    } finally {
      globalThis.fetch = originalFetch;
      await chat.close();
    }
  });

  test("reload makes a config duplicate win and drops the stale catalog source", async () => {
    const { session, configPath } = setup();
    const chat = session();
    try {
      writeFileSync(configPath, JSON.stringify({
        ...CONFIG,
        models: [
          ...CONFIG.models,
          { provider: "nvidia", id: "moonshotai/kimi-k3.1-pro", tags: ["review"], context: 1234 },
        ],
      }));
      chat.reload();
      expect(chat.listModelInfo().find((model) => model.ref === "nvidia/moonshotai/kimi-k3.1-pro"))
        .toMatchObject({ source: "config", context: 1234, tags: ["review"] });
    } finally {
      await chat.close();
    }
  });

  test("a pricing override wins over the catalog price", async () => {
    const priced = {
      ...CONFIG,
      pricing: {
        "nvidia/nvidia/nemotron-3-ultra-550b-a55b": { inputPerM: 1, outputPerM: 2, fonte: "t", verificado: true },
      },
    };
    const { session } = setup(priced);
    const chat = session();
    try {
      expect(chat.listModelInfo().find((model) => model.ref === "nvidia/nvidia/nemotron-3-ultra-550b-a55b")?.price)
        .toMatchObject({ inputPerM: 1, outputPerM: 2 });
    } finally {
      await chat.close();
    }
  });

  test("the turn hydration follows the freshly loaded provider config", async () => {
    const { session, configPath } = setup();
    const chat = session();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => completion()) as unknown as typeof fetch;
    try {
      writeFileSync(configPath, JSON.stringify({
        ...CONFIG,
        providers: {
          nvidia: { kind: "openai-compat", baseUrl: "https://custom.example/v1", credentialRef: "NVIDIA_API_KEY" },
        },
      }));
      await chat.send("hi");
      expect(chat.listModelInfo().map((model) => model.ref)).toEqual(["nvidia/existing"]);
    } finally {
      globalThis.fetch = originalFetch;
      await chat.close();
    }
  });

  test("a custom provider reusing the catalog key does not inherit the cards", async () => {
    const custom = {
      ...CONFIG,
      providers: {
        nvidia: { kind: "openai-compat", baseUrl: "https://custom.example/v1", credentialRef: "NVIDIA_API_KEY" },
      },
    };
    const { session } = setup(custom);
    const chat = session();
    try {
      expect(chat.listModelInfo().map((model) => model.ref)).toEqual(["nvidia/existing"]);
    } finally {
      await chat.close();
    }
  });
});
