/**
 * Per-provider seed contract (S3, #601): `<provider>_models.ts` lists offers,
 * `adapter.ts` describes transport, credentials and quota, and `catalog.ts` only
 * composes. Model facts live in `src/models/catalog.ts`.
 */
import type { ModelStatus, PriceConfig } from "../core/config";
import type { ModelFacts, ModelId } from "../models/catalog";
import { modelFacts } from "../models/catalog";
import { validateFacts } from "../models/overrides";
import type { ProfileModel } from "./profiles";

/** How the provider receives the call. */
export type CallMethod = "chat-completions" | "responses";

/** What a provider offers: a ref plus offer-owned facts; never a secret (I-03). */
export interface ProviderModel {
  /** Curated catalog id; an unknown or misspelled id does not compile. */
  ref: ModelId;
  /** Price per 1M tokens; `null` = no curated price (`n/d`, D-10). */
  price: PriceConfig | null;
  /** Provider declares the model free. */
  free: boolean;
  /** State in this provider's offer; default `active`. */
  status?: ModelStatus;
  /** Retirement date (ISO) named by the typed reference error when this offer is deprecated. */
  retiredAt?: string;
  /** Replacement model id named by the typed reference error when this offer is deprecated. */
  replacement?: ModelId;
  /** Endpoint used by the adapter; default `chat-completions`. */
  callMethod?: CallMethod;
  /** Facts this gateway changes; precedence override > catalog fact. */
  overrides?: Partial<ModelFacts>;
}

/** Effective card after offer overrides are applied over the catalog facts. */
export interface ModelCard extends ModelFacts {
  readonly id: ModelId;
  readonly status: ModelStatus;
  readonly retiredAt?: string;
  readonly replacement?: ModelId;
  readonly callMethod: CallMethod;
  readonly price: PriceConfig | null;
  readonly free: boolean;
}

/** Descriptor of the provider; the wire adapter is still shared by kind. */
export interface ProviderAdapterSeed {
  key: string;
  name: string;
  kind: "openai-compat" | "codex-oauth";
  baseUrl?: string;
  credentialRef?: string;
  credentialsPath?: string;
  quotaDomain?: string;
  models: readonly ProviderModel[];
}

const DEFAULT_CALL_METHOD: CallMethod = "chat-completions";

/** Resolves an offer into the complete card the catalog and UI consume. */
export function effectiveCard(offer: ProviderModel): ModelCard {
  const overrides = offer.overrides ?? {};
  const merged: ModelFacts = { ...modelFacts(offer.ref), ...overrides };
  // A malformed override fails closed here, at resolution, before any call (#625).
  validateFacts(offer.ref, merged, overrides);
  // A narrower gateway context must not leave an output cap bigger than the window.
  const maxOutput = Math.min(merged.maxOutput, merged.context);
  return {
    id: offer.ref,
    context: merged.context,
    maxOutput,
    reasoning: merged.reasoning,
    reasoningOffAllowed: merged.reasoningOffAllowed,
    efforts: [...merged.efforts],
    tools: merged.tools,
    modalities: { input: [...merged.modalities.input], output: [...merged.modalities.output] },
    tags: [...merged.tags],
    status: offer.status ?? "active",
    ...(offer.retiredAt === undefined ? {} : { retiredAt: offer.retiredAt }),
    ...(offer.replacement === undefined ? {} : { replacement: offer.replacement }),
    callMethod: offer.callMethod ?? DEFAULT_CALL_METHOD,
    price: offer.price,
    free: offer.free,
  };
}

/** Projects the cards into the shape consumed by profiles and the wizard. */
export function profileModelsFor(cards: readonly ModelCard[]): ProfileModel[] {
  return cards.map((card) => ({ id: card.id, tags: [...card.tags], context: card.context }));
}
