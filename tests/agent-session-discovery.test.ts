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

function setup() {
  const cwd = mkdtempSync(join(tmpdir(), "astro-session-discovery-"));
  const configPath = join(cwd, "astro.config.json");
  writeFileSync(configPath, JSON.stringify(CONFIG));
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
});
