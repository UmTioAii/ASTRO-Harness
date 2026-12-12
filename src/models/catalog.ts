/**
 * Curated model facts (S3, #601): the single owner of context, output limit,
 * reasoning, efforts, tools, modalities and tags. Offers, price and call method
 * live in `src/providers/<provider>/<provider>_models.ts`; precedence is
 * provider override > catalog fact > code default.
 */
import type { EffortLevel } from "../call-profile";
import type { Tag } from "../tags";

export type ModelModality = "text" | "image" | "audio" | "video" | "file";

export interface ModelModalities {
  readonly input: readonly ModelModality[];
  readonly output: readonly ModelModality[];
}

/** Facts curated once for a model, shared by every provider that offers it. */
export interface ModelFacts {
  readonly context: number;
  /** Maximum output tokens per response, ≤ `context`. */
  readonly maxOutput: number;
  readonly reasoning: boolean;
  /** Whether reasoning can be turned off; `false` = the model always reasons. */
  readonly reasoningOffAllowed: boolean;
  /** Effort levels accepted; empty when the model exposes no configurable levels. */
  readonly efforts: readonly EffortLevel[];
  readonly tools: boolean;
  readonly modalities: ModelModalities;
  /** Closed vocabulary; a typo in a fact or override does not compile (I-21). */
  readonly tags: readonly Tag[];
}

export const MODEL_FACTS = {
  "meta/llama-3.3-70b-instruct": {
    context: 131072, maxOutput: 4096, reasoning: false, reasoningOffAllowed: true, efforts: [], tools: true,
    modalities: { input: ["text"], output: ["text"] },
    tags: ["writing-code", "tools", "long-context"],
  },
  // Codex OAuth preset (#754): facts confirmed for the ChatGPT-login path on
  // 2026-12-01. `gpt-5.5` was retired from that path on 2026-10-14; the offer
  // stays deprecated so a live reference fails instead of silently falling back.
  "gpt-5.5": {
    context: 272000, maxOutput: 128000, reasoning: true, reasoningOffAllowed: true, efforts: ["0", "1", "2", "3"], tools: true,
    modalities: { input: ["text", "image"], output: ["text"] },
    tags: ["writing-code", "tools", "reasoning", "long-context"],
  },
  "gpt-6.2-astra": {
    context: 272000, maxOutput: 128000, reasoning: true, reasoningOffAllowed: false, efforts: ["0", "1", "2", "3", "4"], tools: true,
    modalities: { input: ["text", "image"], output: ["text"] },
    tags: ["writing-code", "tools", "reasoning", "long-context"],
  },
  "gpt-6.2-sol": {
    context: 500000, maxOutput: 128000, reasoning: true, reasoningOffAllowed: false, efforts: ["0", "1", "2", "3", "4"], tools: true,
    modalities: { input: ["text", "image"], output: ["text"] },
    tags: ["writing-code", "tools", "reasoning", "long-context"],
  },
  "gpt-6-astra": {
    context: 272000, maxOutput: 128000, reasoning: true, reasoningOffAllowed: false, efforts: ["0", "1", "2", "3", "4"], tools: true,
    modalities: { input: ["text", "image"], output: ["text"] },
    tags: ["writing-code", "tools", "reasoning", "long-context"],
  },
  "gpt-6.1-sol": {
    context: 500000, maxOutput: 128000, reasoning: true, reasoningOffAllowed: false, efforts: ["0", "1", "2", "3", "4"], tools: true,
    modalities: { input: ["text", "image"], output: ["text"] },
    tags: ["writing-code", "tools", "reasoning", "long-context"],
  },
  "gpt-6.1-terra": {
    context: 500000, maxOutput: 128000, reasoning: true, reasoningOffAllowed: true, efforts: ["0", "1", "2", "3", "4"], tools: true,
    modalities: { input: ["text", "image"], output: ["text"] },
    tags: ["writing-code", "tools", "reasoning", "long-context"],
  },
  "gpt-6-sol": {
    context: 272000, maxOutput: 128000, reasoning: true, reasoningOffAllowed: true, efforts: ["0", "1", "2", "3", "4"], tools: true,
    modalities: { input: ["text", "image"], output: ["text"] },
    tags: ["writing-code", "tools", "reasoning", "long-context"],
  },
  "gpt-6-luna": {
    context: 272000, maxOutput: 128000, reasoning: true, reasoningOffAllowed: true, efforts: ["0", "1", "2", "3", "4"], tools: true,
    modalities: { input: ["text", "image"], output: ["text"] },
    tags: ["writing-code", "tools", "reasoning", "long-context", "fast"],
  },
  // NVIDIA NIM preset (#755): ten models verified on 2026-12-01. When the model
  // page and the API Reference/schema disagree, the schema value wins; the page
  // value stays in the fact and the gateway divergence is an explicit override,
  // so doctor and /usage show both. `efforts: []` = no configurable levels.
  "nvidia/nemotron-3-ultra-550b-a55b": {
    context: 1048576, maxOutput: 32768, reasoning: true, reasoningOffAllowed: true, efforts: ["0", "2", "3"], tools: true,
    modalities: { input: ["text"], output: ["text"] },
    tags: ["reasoning", "long-context"],
  },
  "nvidia/nemotron-3.5-super-vl-120b-a12b": {
    context: 1048576, maxOutput: 131072, reasoning: true, reasoningOffAllowed: true, efforts: ["0", "1", "3"], tools: true,
    modalities: { input: ["text", "image", "video"], output: ["text"] },
    tags: ["tools", "reasoning", "long-context", "vision"],
  },
  "nvidia/nemotron-3.5-lightning-30b-a3b": {
    context: 1048576, maxOutput: 32768, reasoning: true, reasoningOffAllowed: true, efforts: [], tools: true,
    modalities: { input: ["text"], output: ["text"] },
    tags: ["reasoning", "long-context", "fast"],
  },
  "moonshotai/kimi-k3.1-pro": {
    context: 1048576, maxOutput: 65536, reasoning: true, reasoningOffAllowed: false, efforts: ["0", "2", "4"], tools: true,
    modalities: { input: ["text", "image", "video"], output: ["text"] },
    tags: ["writing-code", "tools", "reasoning", "long-context", "vision"],
  },
  "mistralai/mistral-large-4-1t-a52b": {
    context: 1048576, maxOutput: 262144, reasoning: true, reasoningOffAllowed: true, efforts: ["0", "3"], tools: true,
    modalities: { input: ["text", "image"], output: ["text"] },
    tags: ["writing-code", "tools", "reasoning", "long-context", "vision"],
  },
  "minimaxai/minimax-m3.1-flash": {
    context: 1048576, maxOutput: 65536, reasoning: true, reasoningOffAllowed: false, efforts: ["0", "1", "2", "3", "4"], tools: true,
    modalities: { input: ["text", "image"], output: ["text"] },
    tags: ["writing-code", "tools", "reasoning", "long-context", "vision"],
  },
  "stepfun-ai/step-5-preview": {
    context: 1048576, maxOutput: 1048576, reasoning: true, reasoningOffAllowed: false, efforts: [], tools: true,
    modalities: { input: ["text", "image"], output: ["text"] },
    tags: ["writing-code", "tools", "reasoning", "long-context", "vision"],
  },
  "nvidia/nemotron-3.5-bolt-e4b": {
    context: 65536, maxOutput: 65536, reasoning: true, reasoningOffAllowed: true, efforts: [], tools: true,
    modalities: { input: ["text"], output: ["text"] },
    tags: ["tools", "reasoning", "fast"],
  },
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning": {
    context: 262144, maxOutput: 65536, reasoning: true, reasoningOffAllowed: true, efforts: [], tools: true,
    modalities: { input: ["text", "image", "video", "audio"], output: ["text"] },
    tags: ["reasoning", "long-context", "vision"],
  },
  "openai/gpt-4o-mini": {
    context: 128000, maxOutput: 16384, reasoning: false, reasoningOffAllowed: true, efforts: [], tools: true,
    modalities: { input: ["text", "image"], output: ["text"] },
    tags: ["writing-code", "tools", "fast"],
  },
  // OpenRouter preset (#753): the 5 free and 5 paid models that topped the
  // 7-day ranking on 2026-12-01, confirmed against openrouter.ai/api/v1/models
  // and the model pages. Effort levels use the ASTRO scale (low=0..max=4);
  // `minimal` is legacy and not exposed, `none` stays the thinking toggle, and
  // a toggle-only model stays fixed at its documented default (level 2).
  "nvidia/nemotron-3-ultra-550b-a55b:free": {
    context: 1000000, maxOutput: 65536, reasoning: true, reasoningOffAllowed: true, efforts: ["1", "2"], tools: true,
    modalities: { input: ["text"], output: ["text"] },
    tags: ["tools", "reasoning", "long-context"],
  },
  "baidu/ernie-5.5-flash-preview:free": {
    context: 1024000, maxOutput: 921600, reasoning: true, reasoningOffAllowed: true, efforts: ["0", "1", "2"], tools: true,
    modalities: { input: ["text"], output: ["text"] },
    tags: ["writing-text", "tools", "reasoning", "long-context", "fast"],
  },
  "nvidia/nemotron-3.5-super-vl:free": {
    context: 1000000, maxOutput: 131072, reasoning: true, reasoningOffAllowed: true, efforts: ["2"], tools: true,
    modalities: { input: ["text", "image", "video"], output: ["text"] },
    tags: ["tools", "reasoning", "long-context", "vision"],
  },
  "particle-ai/particle-1:free": {
    context: 1048576, maxOutput: 943718, reasoning: true, reasoningOffAllowed: true, efforts: ["0", "1", "2", "3", "4"], tools: true,
    modalities: { input: ["text", "image"], output: ["text"] },
    tags: ["tools", "reasoning", "long-context", "vision"],
  },
  "nvidia/nemotron-3.5-lightning:free": {
    context: 1000000, maxOutput: 65536, reasoning: true, reasoningOffAllowed: true, efforts: ["2"], tools: true,
    modalities: { input: ["text"], output: ["text"] },
    tags: ["tools", "reasoning", "long-context", "fast"],
  },
  "deepseek/deepseek-v4.1-flash-1017": {
    context: 1048576, maxOutput: 384000, reasoning: true, reasoningOffAllowed: true, efforts: ["0", "2", "4"], tools: true,
    modalities: { input: ["text", "image"], output: ["text"] },
    tags: ["writing-code", "tools", "reasoning", "long-context", "vision"],
  },
  "deepseek/deepseek-v4.1-flash": {
    context: 1048576, maxOutput: 943718, reasoning: true, reasoningOffAllowed: true, efforts: ["0", "2", "4"], tools: true,
    modalities: { input: ["text", "image"], output: ["text"] },
    tags: ["writing-code", "tools", "reasoning", "long-context", "vision", "fast"],
  },
  "tencent/hy4-flash": {
    context: 1048576, maxOutput: 65536, reasoning: true, reasoningOffAllowed: true, efforts: ["2"], tools: true,
    modalities: { input: ["text", "image"], output: ["text"] },
    tags: ["tools", "reasoning", "long-context", "vision", "fast"],
  },
  "z-ai/glm-5.3-flash": {
    context: 1048576, maxOutput: 131072, reasoning: true, reasoningOffAllowed: true, efforts: ["0", "2", "4"], tools: true,
    modalities: { input: ["text", "image", "video"], output: ["text"] },
    tags: ["tools", "reasoning", "long-context", "vision"],
  },
  "openai/gpt-6-luna": {
    context: 1050000, maxOutput: 128000, reasoning: true, reasoningOffAllowed: true, efforts: ["0", "1", "2", "3", "4"], tools: true,
    modalities: { input: ["text", "image", "file"], output: ["text"] },
    tags: ["writing-code", "tools", "reasoning", "long-context", "vision"],
  },
} as const satisfies Record<string, ModelFacts>;

/** Union of curated ids: an unknown or misspelled id does not compile. */
export type ModelId = keyof typeof MODEL_FACTS;

/** Runtime guard for ids that arrive as strings (config, snapshots, UI). */
export function isModelId(id: string): id is ModelId {
  return Object.prototype.hasOwnProperty.call(MODEL_FACTS, id);
}

export function modelFacts(id: ModelId): ModelFacts {
  return MODEL_FACTS[id];
}

/**
 * Facts for an arbitrary model id, or `undefined` when the catalog does not know
 * it. Own-property check: a foreign id such as `constructor` must not resolve an
 * inherited member (#961).
 */
export function modelFactsOrUndefined(id: string): ModelFacts | undefined {
  return Object.hasOwn(MODEL_FACTS, id) ? MODEL_FACTS[id as ModelId] : undefined;
}
