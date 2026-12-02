import { describe, expect, test } from "bun:test";
import { modelFacts, type ModelId, type ModelModality } from "../src/models/catalog";
import type { EffortLevel } from "../src/call-profile";
import { OPENROUTER_MODELS } from "../src/providers/openrouter/openrouter_models";
import { effectiveCard } from "../src/providers/seed";
import { priceLabel } from "../src/pricing";
import { isKnownTag } from "../src/tags";
import type { ProviderModel } from "../src/providers/seed";

/**
 * Preset OpenRouter cards (#753): the 5 free and 5 paid models that topped the
 * 7-day token ranking on 2026-12-01, with facts confirmed against the model
 * pages and the machine-readable catalog at openrouter.ai/api/v1/models.
 * Effort levels use the ASTRO scale: low=0, medium=1, high=2, xhigh=3, max=4;
 * `minimal` is legacy and not exposed, `none` is the thinking toggle, and a
 * model whose only control is a toggle stays fixed at its default (level 2).
 */
const CARDS: readonly { ref: ModelId; context: number; maxOutput: number; efforts: readonly EffortLevel[]; modalities: readonly ModelModality[] }[] = [
  { ref: "nvidia/nemotron-3-ultra-550b-a55b:free", context: 1_000_000, maxOutput: 65_536, efforts: ["1", "2"], modalities: ["text"] },
  { ref: "baidu/ernie-5.5-flash-preview:free", context: 1_024_000, maxOutput: 921_600, efforts: ["0", "1", "2"], modalities: ["text"] },
  { ref: "nvidia/nemotron-3.5-super-vl:free", context: 1_000_000, maxOutput: 131_072, efforts: ["2"], modalities: ["text", "image", "video"] },
  { ref: "particle-ai/particle-1:free", context: 1_048_576, maxOutput: 943_718, efforts: ["0", "1", "2", "3", "4"], modalities: ["text", "image"] },
  { ref: "nvidia/nemotron-3.5-lightning:free", context: 1_000_000, maxOutput: 65_536, efforts: ["2"], modalities: ["text"] },
  { ref: "deepseek/deepseek-v4.1-flash-1017", context: 1_048_576, maxOutput: 384_000, efforts: ["0", "2", "4"], modalities: ["text", "image"] },
  { ref: "deepseek/deepseek-v4.1-flash", context: 1_048_576, maxOutput: 943_718, efforts: ["0", "2", "4"], modalities: ["text", "image"] },
  { ref: "tencent/hy4-flash", context: 1_048_576, maxOutput: 65_536, efforts: ["2"], modalities: ["text", "image"] },
  { ref: "z-ai/glm-5.3-flash", context: 1_048_576, maxOutput: 131_072, efforts: ["0", "2", "4"], modalities: ["text", "image", "video"] },
  { ref: "openai/gpt-6-luna", context: 1_050_000, maxOutput: 128_000, efforts: ["0", "1", "2", "3", "4"], modalities: ["text", "image", "file"] },
];

const CARDS_BY_REF = new Map(CARDS.map((card) => [card.ref, card]));

/** The paid offers with their confirmed price per 1M tokens (floor vs standard). */
const PRICES: readonly { ref: ModelId; inputPerM: number; outputPerM: number; verificado: boolean }[] = [
  { ref: "deepseek/deepseek-v4.1-flash-1017", inputPerM: 0.02, outputPerM: 0.2, verificado: true },
  { ref: "deepseek/deepseek-v4.1-flash", inputPerM: 0.051, outputPerM: 0.567, verificado: true },
  { ref: "tencent/hy4-flash", inputPerM: 0.05, outputPerM: 0.2, verificado: false },
  { ref: "z-ai/glm-5.3-flash", inputPerM: 0.0356, outputPerM: 0.0815, verificado: true },
  { ref: "openai/gpt-6-luna", inputPerM: 0.1, outputPerM: 0.5, verificado: true },
];

function offer(ref: string): ProviderModel {
  const found = OPENROUTER_MODELS.find((model) => model.ref === ref);
  if (found === undefined) throw new Error(`offer missing: ${ref}`);
  return found;
}

describe("OpenRouter preset cards (#753)", () => {
  test("the preset offers the 10 ranking models and keeps gpt-4o-mini", () => {
    const refs = OPENROUTER_MODELS.map((model) => model.ref);
    for (const card of CARDS) expect(refs).toContain(card.ref);
    expect(refs).toContain("openai/gpt-4o-mini");
    expect(refs.length).toBe(11);
  });

  test("each curated model has a fact with the confirmed window and levels", () => {
    for (const card of CARDS) {
      const facts = modelFacts(card.ref);
      expect(facts.context).toBe(card.context);
      expect(facts.maxOutput).toBe(card.maxOutput);
      expect(facts.reasoning).toBe(true);
      expect(facts.tools).toBe(true);
      expect(facts.efforts).toEqual([...card.efforts]);
      for (const modality of card.modalities) expect(facts.modalities.input).toContain(modality);
      expect(facts.modalities.output).toEqual(["text"]);
      for (const tag of facts.tags) expect(isKnownTag(tag)).toBe(true); // I-21
    }
  });

  test("the free models carry no price and render as grátis", () => {
    for (const card of CARDS.filter((entry) => entry.ref.endsWith(":free"))) {
      const model = offer(card.ref);
      expect(model.free).toBe(true);
      expect(model.price).toBeNull();
      expect(priceLabel(card.ref, effectiveCard(model).price ?? undefined)).toBe("grátis");
    }
  });

  test("each paid offer carries price, source and verification flag", () => {
    for (const price of PRICES) {
      const model = offer(price.ref);
      expect(model.free).toBe(false);
      expect(model.price).not.toBeNull();
      expect(model.price!.inputPerM).toBe(price.inputPerM);
      expect(model.price!.outputPerM).toBe(price.outputPerM);
      expect(model.price!.fonte).toMatch(/^https:\/\/openrouter\.ai\//);
      expect(model.price!.verificado).toBe(price.verificado);
      // The floor price OpenRouter routes to is never presented as verified.
      if (!price.verificado) expect(priceLabel(price.ref, model.price!)).toContain("não verificado");
    }
  });

  test("every card resolves with maxOutput clamped inside its context", () => {
    for (const model of OPENROUTER_MODELS) {
      const card = effectiveCard(model);
      expect(card.maxOutput).toBeLessThanOrEqual(card.context);
      expect(card.status).toBe("active");
      expect(card.callMethod).toBe("chat-completions");
    }
  });

  test("a card fact is never shared mutable state with the offer", () => {
    const card = effectiveCard(offer("openai/gpt-6-luna"));
    (card.tags as string[]).push("leak");
    expect(modelFacts("openai/gpt-6-luna").tags).not.toContain("leak");
  });
});

// The typed guard keeps an uncurated ref from compiling (mirrors #601).
const _guard: readonly ModelId[] = CARDS.map((card) => card.ref);
void _guard;