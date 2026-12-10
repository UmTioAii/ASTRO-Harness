import { describe, expect, test } from "bun:test";
import { validateConfig } from "../src/core/config";

const BASE = {
  providers: {
    nvidia: {
      kind: "openai-compat",
      baseUrl: "https://integrate.api.nvidia.com/v1",
      credentialRef: "NVIDIA_API_KEY",
    },
  },
  models: [{ provider: "nvidia", id: "existing", tags: ["writing-code"], context: 8192 }],
  agent: { model: "nvidia/existing", maxSteps: 1, tools: [] },
  paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
};
const PRICE = { inputPerM: 1, outputPerM: 2, fonte: "t", verificado: true };

describe("catalog pricing refs (#921)", () => {
  test("accepts a catalog model of a configured provider", () => {
    const config = validateConfig({
      ...BASE,
      pricing: { "nvidia/nvidia/nemotron-3-ultra-550b-a55b": PRICE },
    });
    expect(config.pricing?.["nvidia/nvidia/nemotron-3-ultra-550b-a55b"]).toMatchObject(PRICE);
  });

  test("still rejects a ref that is neither configured nor catalogued", () => {
    expect(() => validateConfig({ ...BASE, pricing: { "nvidia/unknown": PRICE } }))
      .toThrow(/does not match a model declared/);
  });
});
