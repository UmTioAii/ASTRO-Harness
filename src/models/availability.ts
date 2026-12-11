/**
 * Available-model merge (#921): one list for the model screen, with explicit
 * provenance. Config facts win over the curated catalog card, which wins over a
 * discovered id; a discovered id has no card, so its facts stay conservative.
 *
 * Pure: no I/O and no secret (I-03). The caller owns discovery and the catalog
 * eligibility gate (`catalogProviders` mirrors the session kind/baseUrl guard),
 * and supplies the D-10 pricing table.
 */
import type { ModelStatus, PriceConfig } from "../core/config";
import type { CatalogEntry } from "../providers/catalog";
import type { ModelSource } from "./source";

/** Config facts for a model, as the session already exposes them. */
export interface ConfigModelFacts {
  /** `provider/id`; kept for compatibility, but the merge derives the key. */
  ref: string;
  provider: string;
  id: string;
  tags: readonly string[];
  context: number;
  status: ModelStatus;
  price?: PriceConfig;
}

/**
 * One id a provider reported. Structural copy of the discovery response so this
 * module and its tests do not depend on `src/providers/discovery.ts`.
 */
export interface DiscoveredModelInput {
  readonly id: string;
  readonly context?: number;
}

/** The ids one provider reported, in discovery order. */
export interface DiscoveredProviderModels {
  readonly provider: string;
  readonly models: readonly DiscoveredModelInput[];
}

/** A row of the merged list, with where its facts came from. */
export interface AvailableModel {
  ref: string;
  provider: string;
  id: string;
  tags: string[];
  context: number;
  status: ModelStatus;
  price?: PriceConfig;
  source: ModelSource;
  /** Unknown for a config row; `false` for a discovered id (not declared). */
  tools?: boolean;
}

/** A discovered id carries no card: assume the smallest common window. */
export const DISCOVERED_CONTEXT_FALLBACK = 8192;

export function mergeAvailableModels(input: {
  readonly config: readonly ConfigModelFacts[];
  readonly catalog: readonly CatalogEntry[];
  /**
   * Providers whose curated catalog is eligible. The caller applies the same
   * kind/baseUrl gate as the session; a custom gateway passes no provider.
   */
  readonly catalogProviders: readonly string[];
  /** D-10 override, keyed by `provider/id`; wins over the card/config price. */
  readonly pricing?: Record<string, PriceConfig>;
  readonly discovered: readonly DiscoveredProviderModels[];
}): AvailableModel[] {
  const merged = new Map<string, AvailableModel>();
  const priceFor = (ref: string, fallback?: PriceConfig | null): PriceConfig | undefined => {
    const price = input.pricing?.[ref] ?? fallback ?? undefined;
    return price === undefined ? undefined : { ...price };
  };

  // Config first: active rows only, and its facts win over the other sources.
  for (const model of input.config) {
    if (model.status !== "active") continue;
    const ref = `${model.provider}/${model.id}`;
    const price = priceFor(ref, model.price);
    merged.set(ref, {
      ref,
      provider: model.provider,
      id: model.id,
      tags: [...model.tags],
      context: model.context,
      status: model.status,
      ...(price === undefined ? {} : { price }),
      source: "config",
    });
  }

  // Only the caller's eligible providers contribute curated cards.
  const eligible = new Set(input.catalogProviders);
  // The catalog owns the lifecycle: a discovered id backed by an inactive card stays out.
  const cardStatus = new Map<string, string>();
  for (const entry of input.catalog) {
    if (!eligible.has(entry.key)) continue;
    for (const card of entry.cards) {
      cardStatus.set(`${entry.key}/${card.id}`, card.status);
      if (card.status !== "active") continue;
      const ref = `${entry.key}/${card.id}`;
      if (merged.has(ref)) continue;
      const price = priceFor(ref, card.price);
      merged.set(ref, {
        ref,
        provider: entry.key,
        id: card.id,
        tags: [...card.tags],
        context: card.context,
        status: card.status,
        ...(price === undefined ? {} : { price }),
        source: "catalog",
        tools: card.tools,
      });
    }
  }

  for (const result of input.discovered) {
    for (const model of result.models) {
      const ref = `${result.provider}/${model.id}`;
      if (merged.has(ref)) continue;
      if (cardStatus.get(ref) !== undefined && cardStatus.get(ref) !== "active") continue;
      const price = priceFor(ref);
      const context = model.context !== undefined && Number.isInteger(model.context) && model.context > 0
        ? model.context
        : DISCOVERED_CONTEXT_FALLBACK;
      merged.set(ref, {
        ref,
        provider: result.provider,
        id: model.id,
        tags: [],
        context,
        status: "active",
        ...(price === undefined ? {} : { price }),
        source: "discovered",
        tools: false,
      });
    }
  }

  return [...merged.values()].sort(compareModels);
}

/** Provider, then id: a stable order regardless of discovery or config order. */
function compareModels(a: AvailableModel, b: AvailableModel): number {
  if (a.provider !== b.provider) return a.provider < b.provider ? -1 : 1;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}
