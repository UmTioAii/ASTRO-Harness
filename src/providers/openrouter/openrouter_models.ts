/**
 * OpenRouter offers (#601); model facts live in `src/models/catalog.ts`.
 * #753 added the ten models that topped the 7-day ranking on 2026-12-01:
 * five free (slug `:free`, no curated price) and five paid. Floor prices —
 * the cheapest provider OpenRouter routes to — carry `verificado: false`.
 */
import type { ProviderModel } from "../seed";

export const OPENROUTER_MODELS: readonly ProviderModel[] = [
  {
    ref: "openai/gpt-4o-mini",
    price: {
      inputPerM: 0.15,
      outputPerM: 0.6,
      fonte: "https://openrouter.ai/openai/gpt-4o-mini",
      verificado: false,
    },
    free: false,
  },
  { ref: "nvidia/nemotron-3-ultra-550b-a55b:free", price: null, free: true },
  { ref: "baidu/ernie-5.5-flash-preview:free", price: null, free: true },
  { ref: "nvidia/nemotron-3.5-super-vl:free", price: null, free: true },
  { ref: "particle-ai/particle-1:free", price: null, free: true },
  { ref: "nvidia/nemotron-3.5-lightning:free", price: null, free: true },
  {
    ref: "deepseek/deepseek-v4.1-flash-1017",
    price: {
      inputPerM: 0.02,
      outputPerM: 0.2,
      fonte: "https://openrouter.ai/deepseek/deepseek-v4.1-flash-1017",
      verificado: true,
    },
    free: false,
  },
  {
    ref: "deepseek/deepseek-v4.1-flash",
    price: {
      inputPerM: 0.051,
      outputPerM: 0.567,
      fonte: "https://openrouter.ai/deepseek/deepseek-v4.1-flash",
      verificado: true,
    },
    free: false,
  },
  {
    ref: "tencent/hy4-flash",
    price: {
      inputPerM: 0.05,
      outputPerM: 0.2,
      fonte: "https://openrouter.ai/tencent/hy4-flash",
      verificado: false,
    },
    free: false,
  },
  {
    ref: "z-ai/glm-5.3-flash",
    price: {
      inputPerM: 0.0356,
      outputPerM: 0.0815,
      fonte: "https://openrouter.ai/z-ai/glm-5.3-flash",
      verificado: true,
    },
    free: false,
  },
  {
    ref: "openai/gpt-6-luna",
    // Above 272K input tokens OpenRouter bills $0.20/$0.75; PriceConfig has no
    // range field, so the card carries the base price and this note.
    price: {
      inputPerM: 0.1,
      outputPerM: 0.5,
      fonte: "https://openrouter.ai/openai/gpt-6-luna",
      verificado: true,
    },
    free: false,
  },
];
