/**
 * Provider seed catalog: fills the wizard, it is not a whitelist.
 *
 * Per-provider layout (#553, #601): each folder in `src/providers/<provider>/`
 * has the `adapter.ts` (endpoint/credential/kind) and the `<provider>_models.ts`
 * (offers). Model facts live in `src/models/catalog.ts`; this file only composes.
 */
import type { ProfileModel } from "./profiles";
import { ModelOverrideError } from "../models/overrides";
import { effectiveCard, profileModelsFor, type ModelCard, type ProviderAdapterSeed } from "./seed";
import { nvidiaAdapter } from "./nvidia/adapter";
import { codexAdapter } from "./codex/adapter";
import { openrouterAdapter } from "./openrouter/adapter";
import { openaiCompatibleAdapter } from "./openai-compatible/adapter";

export interface CatalogEntry {
  key: string;
  name: string;
  kind: "openai-compat" | "codex-oauth";
  baseUrl?: string;
  credentialRef?: string;
  credentialsPath?: string;
  /** Quota domain of the seed; the wizard writes it to the profile. */
  quotaDomain?: string;
  models: ProfileModel[];
  /** Complete cards (reasoning/effort/price/free) for the provider UI. */
  cards: readonly ModelCard[];
  /** Malformed overrides found while composing (#625); the offer contributes no card. */
  overrideErrors?: readonly ModelOverrideError[];
}

/**
 * Composes one seed into a catalog entry. A malformed override fails closed for
 * that offer (no card) and is recorded for `astro doctor` instead of crashing
 * startup; any other error still propagates.
 */
export function composeEntry(seed: ProviderAdapterSeed): CatalogEntry {
  const cards: ModelCard[] = [];
  const overrideErrors: ModelOverrideError[] = [];
  for (const offer of seed.models) {
    try {
      cards.push(effectiveCard(offer));
    } catch (error) {
      if (!(error instanceof ModelOverrideError)) throw error;
      // Freeze the instance: `message` stays writable on Error, so an unfrozen
      // instance shared with the seed would let a caller rewrite what
      // `astro doctor` reports (#955).
      overrideErrors.push(Object.freeze(error));
    }
  }
  return {
    key: seed.key,
    name: seed.name,
    kind: seed.kind,
    ...(seed.baseUrl === undefined ? {} : { baseUrl: seed.baseUrl }),
    ...(seed.credentialRef === undefined ? {} : { credentialRef: seed.credentialRef }),
    ...(seed.credentialsPath === undefined ? {} : { credentialsPath: seed.credentialsPath }),
    ...(seed.quotaDomain === undefined ? {} : { quotaDomain: seed.quotaDomain }),
    models: profileModelsFor(cards),
    cards,
    ...(overrideErrors.length === 0 ? {} : { overrideErrors: Object.freeze(overrideErrors) }),
  };
}

/** Declared seed order: the same the wizard always showed. */
const SEEDS: readonly ProviderAdapterSeed[] = [
  nvidiaAdapter,
  codexAdapter,
  openrouterAdapter,
  openaiCompatibleAdapter,
];

export const PROVIDER_CATALOG: readonly CatalogEntry[] = SEEDS.map(composeEntry);

/** A caller gets copies: mutating a card or model never corrupts the shared seed (#949). */
function copyCard(card: ModelCard): ModelCard {
  const effort = card.call?.effort;
  return {
    ...card,
    tags: [...card.tags],
    efforts: [...card.efforts],
    modalities: { input: [...card.modalities.input], output: [...card.modalities.output] },
    price: card.price === null ? null : { ...card.price },
    // `call` is part of the seed too: clone the map and the level list so a
    // consumer mutation cannot reach `PROVIDER_CATALOG` (#955).
    ...(card.call === undefined ? {} : {
      call: {
        ...card.call,
        ...(effort === undefined ? {} : {
          effort: {
            ...effort,
            map: { ...effort.map },
            ...(effort.levels === undefined ? {} : { levels: [...effort.levels] }),
          },
        }),
      },
    }),
  };
}

export function catalogEntry(key: string): CatalogEntry | undefined {
  const entry = PROVIDER_CATALOG.find((candidate) => candidate.key === key);
  if (entry === undefined) return undefined;
  return {
    ...entry,
    models: entry.models.map((model) => ({ ...model, tags: [...model.tags] })),
    cards: entry.cards.map(copyCard),
    // The array is copied here; the instances themselves are already frozen at
    // compose time (#955), so sharing them is safe.
    ...(entry.overrideErrors === undefined ? {} : { overrideErrors: [...entry.overrideErrors] }),
  };
}
