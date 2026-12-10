import { describe, expect, test } from "bun:test";
import { modelFacts } from "../src/models/catalog";
import { PROVIDER_CATALOG, catalogEntry } from "../src/providers/catalog";
import { nvidiaAdapter } from "../src/providers/nvidia/adapter";
import { NVIDIA_MODELS } from "../src/providers/nvidia/nvidia_models";
import { codexAdapter } from "../src/providers/codex/adapter";
import { CODEX_MODELS } from "../src/providers/codex/codex_models";
import { openrouterAdapter } from "../src/providers/openrouter/adapter";
import { OPENROUTER_MODELS } from "../src/providers/openrouter/openrouter_models";
import { openaiCompatibleAdapter } from "../src/providers/openai-compatible/adapter";
import { OPENAI_COMPATIBLE_MODELS } from "../src/providers/openai-compatible/openai_compatible_models";
import type { ModelCard } from "../src/providers/seed";
import { effectiveCard } from "../src/providers/seed";

const SEEDS = [
  { adapter: nvidiaAdapter, models: NVIDIA_MODELS },
  { adapter: codexAdapter, models: CODEX_MODELS },
  { adapter: openrouterAdapter, models: OPENROUTER_MODELS },
  { adapter: openaiCompatibleAdapter, models: OPENAI_COMPATIBLE_MODELS },
];

/**
 * Catalog output before the layout change (#553): parity is mandatory. The
 * OpenRouter entry was expanded in #753 (ten models from the 7-day ranking
 * confirmed on 2026-12-01); gpt-4o-mini stays active and first. The Codex entry
 * was expanded in #754 (seven OAuth models + gpt-5.5 deprecated, last). The
 * NVIDIA entry was expanded in #755 (ten NIM models; schema wins conflicts).
 */
const PARITY = JSON.parse(`[
  {"key":"nvidia","name":"NVIDIA","kind":"openai-compat","baseUrl":"https://integrate.api.nvidia.com/v1","credentialRef":"NVIDIA_API_KEY","quotaDomain":"nvidia","models":[{"id":"nvidia/nemotron-3-ultra-550b-a55b","tags":["reasoning","long-context"],"context":1048576},{"id":"nvidia/nemotron-3.5-super-vl-120b-a12b","tags":["tools","reasoning","long-context","vision"],"context":262144},{"id":"nvidia/nemotron-3.5-lightning-30b-a3b","tags":["reasoning","long-context","fast"],"context":1048576},{"id":"moonshotai/kimi-k3.1-pro","tags":["writing-code","tools","reasoning","long-context","vision"],"context":1048576},{"id":"mistralai/mistral-large-4-1t-a52b","tags":["writing-code","tools","reasoning","long-context","vision"],"context":262144},{"id":"minimaxai/minimax-m3.1-flash","tags":["writing-code","tools","reasoning","long-context","vision"],"context":262144},{"id":"stepfun-ai/step-5-preview","tags":["writing-code","tools","reasoning","long-context","vision"],"context":1048576},{"id":"z-ai/glm-5.3-flash","tags":["tools","reasoning","long-context","vision"],"context":1048576},{"id":"nvidia/nemotron-3.5-bolt-e4b","tags":["tools","reasoning","fast"],"context":65536},{"id":"nvidia/nemotron-3-nano-omni-30b-a3b-reasoning","tags":["reasoning","long-context","vision"],"context":262144}]},
  {"key":"codex","name":"Codex","kind":"codex-oauth","credentialsPath":"~/.codex/auth.json","quotaDomain":"codex","models":[{"id":"gpt-6.2-astra","tags":["writing-code","tools","reasoning","long-context"],"context":272000},{"id":"gpt-6.2-sol","tags":["writing-code","tools","reasoning","long-context"],"context":500000},{"id":"gpt-6-astra","tags":["writing-code","tools","reasoning","long-context"],"context":272000},{"id":"gpt-6.1-sol","tags":["writing-code","tools","reasoning","long-context"],"context":500000},{"id":"gpt-6.1-terra","tags":["writing-code","tools","reasoning","long-context"],"context":500000},{"id":"gpt-6-sol","tags":["writing-code","tools","reasoning","long-context"],"context":272000},{"id":"gpt-6-luna","tags":["writing-code","tools","reasoning","long-context","fast"],"context":272000},{"id":"gpt-5.5","tags":["writing-code","tools","reasoning","long-context"],"context":272000}]},
  {"key":"openrouter","name":"OpenRouter","kind":"openai-compat","baseUrl":"https://openrouter.ai/api/v1","credentialRef":"OPENROUTER_API_KEY","quotaDomain":"openrouter","models":[{"id":"openai/gpt-4o-mini","tags":["writing-code","tools","fast"],"context":128000},{"id":"nvidia/nemotron-3-ultra-550b-a55b:free","tags":["tools","reasoning","long-context"],"context":1000000},{"id":"baidu/ernie-5.5-flash-preview:free","tags":["writing-text","tools","reasoning","long-context","fast"],"context":1024000},{"id":"nvidia/nemotron-3.5-super-vl:free","tags":["tools","reasoning","long-context","vision"],"context":1000000},{"id":"particle-ai/particle-1:free","tags":["tools","reasoning","long-context","vision"],"context":1048576},{"id":"nvidia/nemotron-3.5-lightning:free","tags":["tools","reasoning","long-context","fast"],"context":1000000},{"id":"deepseek/deepseek-v4.1-flash-1017","tags":["writing-code","tools","reasoning","long-context","vision"],"context":1048576},{"id":"deepseek/deepseek-v4.1-flash","tags":["writing-code","tools","reasoning","long-context","vision","fast"],"context":1048576},{"id":"tencent/hy4-flash","tags":["tools","reasoning","long-context","vision","fast"],"context":1048576},{"id":"z-ai/glm-5.3-flash","tags":["tools","reasoning","long-context","vision"],"context":1048576},{"id":"openai/gpt-6-luna","tags":["writing-code","tools","reasoning","long-context","vision"],"context":1050000}]},
  {"key":"openai-compatible","name":"OpenAI Compatible","kind":"openai-compat","quotaDomain":"openai-compatible","models":[]}
]`);

describe("per-provider layout (#553)", () => {
  test("catalog output is exactly the pre-refactor output", () => {
    const derived = PROVIDER_CATALOG.map((entry) => ({
      key: entry.key,
      name: entry.name,
      kind: entry.kind,
      ...(entry.baseUrl === undefined ? {} : { baseUrl: entry.baseUrl }),
      ...(entry.credentialRef === undefined ? {} : { credentialRef: entry.credentialRef }),
      ...(entry.credentialsPath === undefined ? {} : { credentialsPath: entry.credentialsPath }),
      ...(entry.quotaDomain === undefined ? {} : { quotaDomain: entry.quotaDomain }),
      models: entry.models,
    }));
    expect(derived).toEqual(PARITY);
  });

  test("each catalog entry derives from its provider adapter and models file", () => {
    for (const { adapter, models } of SEEDS) {
      const entry = catalogEntry(adapter.key);
      expect(entry).toBeDefined();
      expect(entry!.models.map((model) => model.id)).toEqual(models.map((offer) => offer.ref));
    }
  });

  test("every model card declares the full contract", () => {
    const cards: ModelCard[] = SEEDS.flatMap((seed) => seed.models.map((offer) => effectiveCard(offer)));
    expect(cards.length).toBeGreaterThan(0);
    for (const card of cards) {
      expect(typeof card.id).toBe("string");
      expect(card.id.length).toBeGreaterThan(0);
      expect(Array.isArray(card.tags)).toBe(true);
      expect(card.context).toBeGreaterThan(0);
      expect(card.maxOutput).toBeLessThanOrEqual(card.context);
      expect(["active", "deprecated", "disabled"]).toContain(card.status);
      expect(typeof card.reasoning).toBe("boolean");
      expect(["chat-completions", "responses"]).toContain(card.callMethod);
      expect(Array.isArray(card.efforts)).toBe(true);
      if (card.price !== null) {
        expect(card.price.inputPerM).toBeGreaterThanOrEqual(0);
        expect(card.price.outputPerM).toBeGreaterThanOrEqual(0);
        expect(card.price.fonte).toMatch(/^https?:\/\//);
        expect(typeof card.price.verificado).toBe("boolean");
      }
      expect(typeof card.free).toBe("boolean");
      // A reasoning model may expose no configurable levels (always-on or toggle-only).
      if (!card.reasoning) expect(card.efforts).toHaveLength(0);
      if (card.free) expect(card.price === null || (card.price.inputPerM === 0 && card.price.outputPerM === 0)).toBe(true);
    }
    expect(cards.some((card) => card.reasoning)).toBe(true);
  });

  test("seeds only name credentials, never carry a value (I-03)", () => {
    for (const { adapter, models } of SEEDS) {
      if (adapter.credentialRef !== undefined) expect(adapter.credentialRef).toMatch(/^[A-Z_][A-Z0-9_]*$/);
      expect(JSON.stringify(adapter) + JSON.stringify(models)).not.toMatch(/sk-|api[_-]?key\s*[:=]/i);
    }
  });

  test("cards exposed by the catalog do not share state with the catalog facts", () => {
    const entry = catalogEntry("nvidia")!;
    (entry.cards[0]!.tags as string[]).push("leak");
    expect(modelFacts("meta/llama-3.3-70b-instruct").tags).not.toContain("leak");
  });

  test("cards reach the catalog entry for the provider UI", () => {
    const entry = catalogEntry("nvidia");
    expect(entry!.cards.map((card) => card.id)).toEqual(NVIDIA_MODELS.map((offer) => offer.ref));
  });
});
