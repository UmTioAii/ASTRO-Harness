import { describe, expect, test } from "bun:test";
import type { EffortLevel } from "../src/call-profile";
import { modelFacts, type ModelId, type ModelModality } from "../src/models/catalog";
import { overrideNotes } from "../src/models/overrides";
import { priceLabel } from "../src/pricing";
import { composeEntry } from "../src/providers/catalog";
import { modelFactFor } from "../src/doctor";
import { nvidiaAdapter } from "../src/providers/nvidia/adapter";
import { NVIDIA_MODELS } from "../src/providers/nvidia/nvidia_models";
import { effectiveCard, type ProviderModel } from "../src/providers/seed";
import { OpenAICompatProvider } from "../src/providers/openai-compat";
import { ProviderError } from "../src/providers/types";
import { isKnownTag, type Tag } from "../src/tags";

/**
 * NVIDIA NIM preset cards (#755): the ten models verified on 2026-12-01.
 * When the model page and the API Reference/schema disagree, the schema value
 * wins; the page value stays in the catalog fact and the gateway divergence is
 * an explicit override, so `astro doctor` and `/usage` show both values.
 * `efforts: []` means the model exposes no configurable levels; `reasoning`
 * stays true because the model reasons. `reasoningOffAllowed: false` means the
 * model has no off path (step-5 always reasons).
 */
interface Row {
  ref: ModelId;
  catalogContext: number;
  context: number;
  maxOutput: number;
  effectiveMaxOutput?: number;
  efforts: readonly EffortLevel[];
  catalogModalities: readonly ModelModality[];
  modalities: readonly ModelModality[];
  catalogTools: boolean;
  tools: boolean;
  catalogReasoningOffAllowed: boolean;
  reasoningOffAllowed: boolean;
  tags: readonly Tag[];
  conflicts: readonly string[];
}

const ROWS: readonly Row[] = [
  { ref: "nvidia/nemotron-3-ultra-550b-a55b", catalogContext: 1_048_576, context: 1_048_576, maxOutput: 32_768,
    efforts: ["0", "2", "3"], catalogModalities: ["text"], modalities: ["text"], catalogTools: true, tools: false,
    catalogReasoningOffAllowed: true, reasoningOffAllowed: true, tags: ["reasoning", "long-context"], conflicts: ["tools"] },
  { ref: "nvidia/nemotron-3.5-super-vl-120b-a12b", catalogContext: 1_048_576, context: 262_144, maxOutput: 131_072,
    efforts: ["0", "1", "3"], catalogModalities: ["text", "image", "video"], modalities: ["text", "image", "video"], catalogTools: true, tools: true,
    catalogReasoningOffAllowed: true, reasoningOffAllowed: true, tags: ["tools", "reasoning", "long-context", "vision"], conflicts: ["context"] },
  { ref: "nvidia/nemotron-3.5-lightning-30b-a3b", catalogContext: 1_048_576, context: 1_048_576, maxOutput: 32_768,
    efforts: [], catalogModalities: ["text"], modalities: ["text"], catalogTools: true, tools: false,
    catalogReasoningOffAllowed: true, reasoningOffAllowed: true, tags: ["reasoning", "long-context", "fast"], conflicts: ["tools"] },
  { ref: "moonshotai/kimi-k3.1-pro", catalogContext: 1_048_576, context: 1_048_576, maxOutput: 65_536,
    efforts: ["0", "2", "4"], catalogModalities: ["text", "image", "video"], modalities: ["text", "image"], catalogTools: true, tools: true,
    catalogReasoningOffAllowed: false, reasoningOffAllowed: false, tags: ["writing-code", "tools", "reasoning", "long-context", "vision"], conflicts: ["modalities"] },
  { ref: "mistralai/mistral-large-4-1t-a52b", catalogContext: 1_048_576, context: 262_144, maxOutput: 262_144,
    efforts: ["0", "3"], catalogModalities: ["text", "image"], modalities: ["text", "image"], catalogTools: true, tools: true,
    catalogReasoningOffAllowed: true, reasoningOffAllowed: true, tags: ["writing-code", "tools", "reasoning", "long-context", "vision"], conflicts: ["context"] },
  { ref: "minimaxai/minimax-m3.1-flash", catalogContext: 1_048_576, context: 262_144, maxOutput: 65_536,
    efforts: ["0", "1", "2", "3", "4"], catalogModalities: ["text", "image"], modalities: ["text", "image", "video"], catalogTools: true, tools: true,
    catalogReasoningOffAllowed: false, reasoningOffAllowed: false, tags: ["writing-code", "tools", "reasoning", "long-context", "vision"], conflicts: ["context", "modalities"] },
  { ref: "stepfun-ai/step-5-preview", catalogContext: 1_048_576, context: 1_048_576, maxOutput: 1_048_576,
    efforts: [], catalogModalities: ["text", "image"], modalities: ["text", "image"], catalogTools: true, tools: true,
    catalogReasoningOffAllowed: false, reasoningOffAllowed: false, tags: ["writing-code", "tools", "reasoning", "long-context", "vision"], conflicts: [] },
  { ref: "z-ai/glm-5.3-flash", catalogContext: 1_048_576, context: 1_048_576, maxOutput: 131_072, effectiveMaxOutput: 1_024,
    efforts: ["0", "2", "4"], catalogModalities: ["text", "image", "video"], modalities: ["text", "image"], catalogTools: true, tools: false,
    catalogReasoningOffAllowed: true, reasoningOffAllowed: false, tags: ["tools", "reasoning", "long-context", "vision"], conflicts: ["maxOutput", "reasoningOff", "tools", "modalities"] },
  { ref: "nvidia/nemotron-3.5-bolt-e4b", catalogContext: 65_536, context: 65_536, maxOutput: 65_536,
    efforts: [], catalogModalities: ["text"], modalities: ["text"], catalogTools: true, tools: true,
    catalogReasoningOffAllowed: true, reasoningOffAllowed: true, tags: ["tools", "reasoning", "fast"], conflicts: [] },
  { ref: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning", catalogContext: 262_144, context: 262_144, maxOutput: 65_536,
    efforts: [], catalogModalities: ["text", "image", "video", "audio"], modalities: ["text", "image", "video", "audio"], catalogTools: true, tools: false,
    catalogReasoningOffAllowed: true, reasoningOffAllowed: true, tags: ["reasoning", "long-context", "vision"], conflicts: ["tools"] },
];

function offer(ref: string): ProviderModel {
  const found = NVIDIA_MODELS.find((model) => model.ref === ref);
  if (found === undefined) throw new Error(`offer missing: ${ref}`);
  return found;
}

describe("NVIDIA NIM preset cards (#755)", () => {
  test("the preset offers exactly the ten verified models with no invented price", () => {
    expect(NVIDIA_MODELS.map((model) => model.ref)).toEqual(ROWS.map((row) => row.ref));
    for (const model of NVIDIA_MODELS) {
      expect(model.price).toBeNull();
      expect(model.free).toBe(false);
      const card = effectiveCard(model);
      expect(card.price).toBeNull();
      expect(priceLabel(card.id, card.price ?? undefined)).toBe("n/d");
      expect(card.status).toBe("active");
      expect(card.callMethod).toBe("chat-completions");
    }
  });

  test("each card carries the confirmed facts and the schema wins over the page", () => {
    for (const row of ROWS) {
      const facts = modelFacts(row.ref);
      expect(facts.context).toBe(row.catalogContext);
      expect(facts.maxOutput).toBe(row.maxOutput);
      expect(facts.reasoning).toBe(true);
      expect(facts.reasoningOffAllowed).toBe(row.catalogReasoningOffAllowed);
      expect(facts.efforts).toEqual([...row.efforts]);
      expect(facts.tools).toBe(row.catalogTools);
      expect(facts.modalities.input).toEqual([...row.catalogModalities]);
      expect(facts.modalities.output).toEqual(["text"]);
      expect(facts.tags).toEqual([...row.tags]);
      for (const tag of facts.tags) expect(isKnownTag(tag)).toBe(true); // I-21

      const card = effectiveCard(offer(row.ref));
      expect(card.context).toBe(row.context);
      expect(card.tools).toBe(row.tools);
      expect(card.reasoningOffAllowed).toBe(row.reasoningOffAllowed);
      expect(card.modalities.input).toEqual([...row.modalities]);
      expect(card.maxOutput).toBe(row.effectiveMaxOutput ?? row.maxOutput);
      expect(card.maxOutput).toBeLessThanOrEqual(card.context);
    }
  });

  test("every conflict stays visible in the doctor/usage override notes", () => {
    for (const row of ROWS) {
      const notes = overrideNotes(effectiveCard(offer(row.ref))).map((note) => note.field);
      expect(notes).toEqual([...row.conflicts]);
    }
    const entry = composeEntry(nvidiaAdapter);
    const fact = modelFactFor("nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b", [entry]);
    expect(fact?.overrides).toContainEqual({ field: "context", effective: "262144", catalog: "1048576" });
    const tools = modelFactFor("nvidia/nvidia/nemotron-3-ultra-550b-a55b", [entry]);
    expect(tools?.overrides).toContainEqual({ field: "tools", effective: "false", catalog: "true" });
  });

  test("a reasoning model may expose no configurable levels", () => {
    for (const row of ROWS.filter((item) => item.efforts.length === 0)) {
      expect(modelFacts(row.ref).reasoning).toBe(true);
      expect(modelFacts(row.ref).efforts).toEqual([]);
      expect(effectiveCard(offer(row.ref)).efforts).toEqual([]);
    }
  });

  test("a NIM card that cannot disable reasoning fails closed before the request", async () => {
    let fetched = false;
    const provider = new OpenAICompatProvider({
      baseUrl: "https://integrate.api.nvidia.com/v1",
      apiKey: "test-key",
      reasoningOffAllowed: false,
      call: {
        effort: {
          param: "reasoning_effort",
          map: { "0": "none", "1": "low", "2": "medium", "3": "high", "4": "max" },
        },
      },
      fetchFn: async () => {
        fetched = true;
        throw new Error("network must not be reached");
      },
    });
    const result = provider.complete({
      model: "stepfun-ai/step-5-preview",
      messages: [{ role: "user", content: "hi" }],
      call: { lvl: 0 },
    });
    await expect(result).rejects.toBeInstanceOf(ProviderError);
    await expect(result).rejects.toMatchObject({ errClass: "invalid_request" });
    await expect(result).rejects.toThrow(/step-5-preview.*none/);
    expect(fetched).toBe(false);
  });

  test("the toggle-off path is rejected for an always-on NIM card", async () => {
    let fetched = false;
    const provider = new OpenAICompatProvider({
      baseUrl: "https://integrate.api.nvidia.com/v1",
      apiKey: "test-key",
      reasoningOffAllowed: false,
      call: { thinking: { mode: "toggle", param: "chat_template_kwargs.enable_thinking", on: "true", off: "false" } },
      fetchFn: async () => {
        fetched = true;
        throw new Error("network must not be reached");
      },
    });
    const result = provider.complete({
      model: "stepfun-ai/step-5-preview",
      messages: [{ role: "user", content: "hi" }],
      call: { thinking: "off" },
    });
    await expect(result).rejects.toMatchObject({ errClass: "invalid_request" });
    expect(fetched).toBe(false);
  });
});
