import type { AstroConfig, ModelConfig, ModelStatus, NamedAgentConfig, ProfileConfig } from "./config";
import { ConfigError } from "./config";
import { missingCapabilities, type Capability } from "../capabilities";
import type { CallConfig, EffortLevel } from "../call-profile";
import { modelFacts, type ModelFacts, type ModelId } from "../models/catalog";
import { cardFor, type CardFacts } from "../models/overrides";
import { PROVIDER_CATALOG } from "../providers/catalog";

/** Facts keyed by model id, so a renamed provider still resolves its levels (#961). */
function effortsById(id: string): readonly EffortLevel[] | undefined {
  const facts = modelFacts(id as ModelId) as ModelFacts | undefined;
  return facts?.efforts;
}

/**
 * Resolves the call profile for one model. User configuration wins, the card
 * supplies the default, and a user map inherits the levels the model accepts so
 * a selection the backend would reject is still clamped.
 */
function resolveCall(user: CallConfig | undefined, card: CardFacts | undefined, id: string): CallConfig | undefined {
  const base = user ?? card?.call;
  if (base === undefined) return undefined;
  const effort = base.effort;
  if (effort === undefined) return base;
  if (effort.levels !== undefined) return base;
  // A model with no configurable levels has nothing to clamp.
  const supported = card?.efforts ?? effortsById(id);
  if (supported === undefined || supported.length === 0) return base;
  // A user map may cover only part of the levels. Inheriting the full list would
  // let a clamp land on a level with no mapping, which sends nothing; the allowed
  // set is the intersection, and an empty one fails closed.
  const levels = supported.filter((level) => effort.map[level] !== undefined);
  if (levels.length === 0) {
    throw new ConfigError(
      `model "${id}" call.effort.map covers none of the supported levels (${supported.join(",")})`,
    );
  }
  return { ...base, effort: { ...effort, levels } };
}

/** Modelo da configuração com o status sempre resolvido. */
export type ModelEntry = ModelConfig & { status: ModelStatus };

/** Agent nomeado da configuração. */
export type AgentEntry = NamedAgentConfig;

/**
 * Índice dos modelos e agents declarados na configuração.
 */
export class Registry {
  readonly #models = new Map<string, ModelEntry>();
  readonly #agents = new Map<string, AgentEntry>();
  readonly #profiles = new Map<string, ProfileConfig>();
  readonly #providers = new Set<string>();

  constructor(config: AstroConfig) {
    for (const provider of Object.keys(config.providers)) this.#providers.add(provider);
    for (const model of config.models) {
      const key = `${model.provider}/${model.id}`;
      // C6: a tabela global de preços sobrescreve model.price — uma só fonte para todos os consumidores (D-10)
      const price = config.pricing?.[key] ?? model.price;
      // One resolution point: user configuration wins, the provider card supplies
      // the default. `callFor` and the request body read this same entry.
      const call = resolveCall(model.call, cardFor(key, PROVIDER_CATALOG), model.id);
      this.#models.set(key, {
        ...model,
        status: model.status ?? "active",
        ...(price === undefined ? {} : { price }),
        ...(call === undefined ? {} : { call }),
      });
    }
    if (config.modelPool) {
      for (const [name, profile] of Object.entries(config.modelPool)) {
        this.#profiles.set(name, { ...profile });
      }
    }
    if (config.agents) {
      for (const [name, agent] of Object.entries(config.agents)) {
        this.#agents.set(name, { ...agent });
      }
    }
  }

  /** Devolve o modelo com a chave informada, qualquer que seja o status. */
  get(key: string): ModelEntry | undefined {
    return this.#models.get(key);
  }

  /**
   * Adds a session-only model (#921): a configured model with the same ref
   * always wins, and nothing is written to the config file.
   */
  addModel(model: ModelEntry): boolean {
    const key = `${model.provider}/${model.id}`;
    if (this.#models.has(key) || !this.#providers.has(model.provider) || model.status !== "active") return false;
    // A session-only model must resolve the same card default as the constructor,
    // otherwise switching to it silently loses the reasoning profile.
    const call = resolveCall(model.call, cardFor(key, PROVIDER_CATALOG), model.id);
    this.#models.set(key, { ...model, ...(call === undefined ? {} : { call }) });
    return true;
  }

  /** Devolve o modelo apenas se estiver ativo E atender às capabilities exigidas; caso contrário lança ConfigError. */
  require(key: string, required?: readonly Capability[]): ModelEntry {
    const model = this.#models.get(key);
    if (model === undefined) {
      throw new ConfigError(`model "${key}" not found in the configuration`);
    }
    if (model.status !== "active") {
      throw new ConfigError(
        `model "${key}" is not active (status: "${model.status}"); ` +
          `select an active model in the configuration`,
      );
    }
    if (required !== undefined && required.length > 0) {
      const missing = missingCapabilities(model, required);
      if (missing.length > 0) {
        throw new ConfigError(
          `model "${key}" does not meet the required capabilities: ${missing.join(", ")}; ` +
            `declare the capabilities of the model or choose another one in the configuration`,
        );
      }
    }
    return model;
  }

  /** Lista os modelos ativos, opcionalmente filtrando por tags e capabilities exigidas. */
  list(filter?: { tags?: string[]; capabilities?: Capability[] }): ModelEntry[] {
    const tags = filter?.tags;
    const capabilities = filter?.capabilities;
    return [...this.#models.values()].filter(
      (model) =>
        model.status === "active" &&
        (tags === undefined || tags.every((tag) => model.tags.includes(tag))) &&
        (capabilities === undefined ||
          missingCapabilities(model, capabilities).length === 0),
    );
  }

  /** Devolve o agent nomeado, se existir. */
  getAgent(name: string): AgentEntry | undefined {
    return this.#agents.get(name);
  }

  /** Devolve o agent nomeado; lança ConfigError se não existir. */
  requireAgent(name: string): AgentEntry {
    const agent = this.#agents.get(name);
    if (agent === undefined) {
      throw new ConfigError(`agent "${name}" not found in the configuration`);
    }
    return agent;
  }

  /** Lista todos os agents nomeados. */
  listAgents(): AgentEntry[] {
    return [...this.#agents.values()];
  }

  listAgentNames(): string[] { return [...this.#agents.keys()]; }

  /** Devolve o ModelEntry ativo resolvido do profile (F-27, ADR-0007). */
  resolveProfile(name: string): ModelEntry {
    const profile = this.#profiles.get(name);
    if (profile === undefined) {
      throw new ConfigError(
        this.#profiles.size === 0
          ? `profile "${name}" not found: the config does not declare "modelPool"`
          : `profile "${name}" not found in the modelPool of the configuration`,
      );
    }
    return this.require(profile.model);
  }

  /** Resolve o ModelEntry do agent: profile da pool (F-29, ADR-0007) ou model direto. */
  resolveModel(agent: { model: string; profile?: string }): ModelEntry {
    return agent.profile === undefined ? this.require(agent.model) : this.resolveProfile(agent.profile);
  }
}
