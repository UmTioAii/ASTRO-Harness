/**
 * NVIDIA NIM offers (#601, #755); model facts live in `src/models/catalog.ts`.
 * The ten models were verified on 2026-12-01. When the model page and the API
 * Reference/schema disagree, the schema value wins; the page value stays in the
 * catalog fact and the divergence is an explicit override, so `astro doctor`
 * and `/usage` show both. NIM bills through a free tier and publishes no
 * per-token price on these pages, so every price stays `null` (`n/d`).
 */
import type { ProviderModel } from "../seed";

export const NVIDIA_MODELS: readonly ProviderModel[] = [
  {
    // Page says tools supported; the schema has no tools field. Conservative.
    ref: "nvidia/nemotron-3-ultra-550b-a55b",
    price: null,
    free: false,
    overrides: { tools: false },
  },
  {
    // Page also says 1M; the schema/Specifications value is 262,144.
    ref: "nvidia/nemotron-3.5-super-vl-120b-a12b",
    price: null,
    free: false,
    overrides: { context: 262_144 },
  },
  {
    // Page says tools supported; the schema has no tools field. Conservative.
    ref: "nvidia/nemotron-3.5-lightning-30b-a3b",
    price: null,
    free: false,
    overrides: { tools: false },
  },
  {
    // Video appears on the page but not in the schema Input Types.
    ref: "moonshotai/kimi-k3.1-pro",
    price: null,
    free: false,
    overrides: { modalities: { input: ["text", "image"], output: ["text"] } },
  },
  {
    // Page also says 1M; the schema/Specifications value is 262,144.
    ref: "mistralai/mistral-large-4-1t-a52b",
    price: null,
    free: false,
    overrides: { context: 262_144 },
  },
  {
    // Page also says 1M; the schema value is 262,144. Video is in the schema
    // but not in the page Input Types; the schema wins.
    ref: "minimaxai/minimax-m3.1-flash",
    price: null,
    free: false,
    overrides: {
      context: 262_144,
      modalities: { input: ["text", "image", "video"], output: ["text"] },
    },
  },
  {
    // Reasoning is always on (cannot be disabled); maxOutput clamps to context.
    ref: "stepfun-ai/step-5-preview",
    price: null,
    free: false,
  },
  {
    // NIM caps output at 1,024 and says tools supported; the schema has no
    // tools field. The shared catalog fact is richer, so the gateway
    // divergence is explicit: maxOutput, off path, tools and modalities.
    ref: "z-ai/glm-5.3-flash",
    price: null,
    free: false,
    overrides: {
      maxOutput: 1_024,
      reasoningOffAllowed: false,
      tools: false,
      modalities: { input: ["text", "image"], output: ["text"] },
    },
  },
  {
    // Standalone gateway; the `stg/` model-id prefix is a transport quirk that
    // needs a live call to verify and stays out of the card (issue #755).
    ref: "nvidia/nemotron-3.5-bolt-e4b",
    price: null,
    free: false,
  },
  {
    // Page says tools supported; the schema has no tools field. Conservative.
    ref: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
    price: null,
    free: false,
    overrides: { tools: false },
  },
];
