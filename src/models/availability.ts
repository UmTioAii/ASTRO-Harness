/**
 * Available-model merge (#921): one list for the model screen, with explicit
 * provenance. Config facts win over the curated catalog card, which wins over a
 * discovered id; a discovered id has no card, so its facts stay conservative.
 *
 * Pure: no I/O and no secret (I-03). The caller owns discovery and passes the
 * response in, so this module never talks to a provider.
 */
import type { ModelStatus, PriceConfig } from "../core/config";
import type { CatalogEntry } from "../providers/catalog";
import type { ModelSource } from "./source";

/** Config facts for a model, as the session already exposes them. */
export interface ConfigModelFacts {
  /** `provider/id`; the dedup key shared with the catalog and discovery. */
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
  readonly discovered: readonly DiscoveredProviderModels[];
}): AvailableModel[] {
  const merged = new Map<string, AvailableModel>();

  // Config first: its facts win over both of the other sources.
  for (const model of input.config) {
    merged.set(model.ref, {
      ref: model.ref,
      provider: model.provider,
      id: model.id,
      tags: [...model.tags],
      context: model.context,
      status: model.status,
      ...(model.price === undefined ? {} : { price: model.price }),
      source: "config",
    });
  }

  // Catalog cards only describe providers the session actually has.
  const providers = new Set(input.config.map((model) => model.provider));
  for (const result of input.discovered) providers.add(result.provider);

  for (const entry of input.catalog) {
    if (!providers.has(entry.key)) continue;
    for (const card of entry.cards) {
      if (card.status !== "active") continue;
      const ref = `${entry.key}/${card.id}`;
      if (merged.has(ref)) continue;
      merged.set(ref, {
        ref,
        provider: entry.key,
        id: card.id,
        tags: [...card.tags],
        context: card.context,
        status: card.status,
        ...(card.price === null ? {} : { price: card.price }),
        source: "catalog",
        tools: card.tools,
      });
    }
  }

  for (const result of input.discovered) {
    for (const model of result.models) {
      const ref = `${result.provider}/${model.id}`;
      if (merged.has(ref)) continue;
      merged.set(ref, {
        ref,
        provider: result.provider,
        id: model.id,
        tags: [],
        context: model.context ?? DISCOVERED_CONTEXT_FALLBACK,
        status: "active",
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
