import { existsSync } from "node:fs";
import { globalConfigPath, astroHomePath } from "../astro-home";
import { assertLayerSchema, mergeConfigLayers, mergeModelLayers } from "../config-overlay";
import {
  canonicalizeConfigAliases,
  ConfigError,
  inspectConfigDocument,
  isPlainObject,
  loadConfigRaw,
  type ConfigErrorCode,
} from "../core/config";
import { looksLikeSecret } from "../secrets";
import { redactSecrets } from "../sanitize-external";
import { join } from "node:path";
import { loadProfileStore, profileStoreFromConfig, resolveEffectiveConfig } from "./profiles";
import { PROVIDER_CATALOG } from "./catalog";

export type ReferenceKind = "model" | "provider" | "credential" | "profile";
export type ReferenceLayer = "project" | "global" | "store";
export type ReferenceReason = "missing" | "inactive";

export interface ReferenceDescriptor {
  readonly kind: ReferenceKind;
  readonly layer: ReferenceLayer;
  readonly source: string;
  readonly pointer: string;
  readonly displayRef: string | undefined;
  readonly executable: boolean;
  readonly reason?: ReferenceReason;
}

export interface ReferenceSourceLayer {
  readonly layer: ReferenceLayer;
  readonly source: string;
  readonly value: Record<string, unknown>;
  /** Legacy stores contribute profiles; a config-backed store already has them in the global layer. */
  readonly includeProviders?: boolean;
}

export interface ReferenceSourceSet {
  readonly project?: ReferenceSourceLayer;
  readonly global?: ReferenceSourceLayer;
  readonly store?: ReferenceSourceLayer;
  /** Non-secret ephemeral provider definitions used only to classify existence, never inventoried as file references. */
  readonly runtime?: { readonly providers: Record<string, unknown>; readonly models: readonly unknown[] };
  readonly selection: {
    readonly providerFlag?: string;
    readonly envProvider?: string;
    readonly ignoreStoredSelection: boolean;
    readonly selectedModel?: string;
    /** Effective root composition retained for unqualified delegation targets. */
    readonly composedModel?: string;
    readonly composedProvider?: string;
    /** Named execution target used at actual delegation; absent keeps startup entry semantics. */
    readonly selectedAgent?: string;
  };
}

export interface ReferenceInventory {
  readonly sources: ReferenceSourceSet;
  readonly descriptors: readonly ReferenceDescriptor[];
  readonly selectedProvider: string | undefined;
  readonly selectedModel: string | undefined;
}

export interface ReadReferenceSourcesOptions {
  readonly configPath: string;
  readonly env?: Record<string, string | undefined>;
  readonly provider?: string;
  readonly ignoreStoredSelection?: boolean;
  readonly selectedModel?: string;
  readonly allowMissing?: boolean;
  readonly noGlobalConfig?: boolean;
}

const SAFE_REFERENCE = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;
const OPAQUE_HEX = /^[a-f0-9]{32,}$/i;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** Only ordinary public identifiers are displayable; credential paths and opaque values are suppressed. */
export function safeReferenceDisplay(value: string): string | undefined {
  if (value.length === 0 || value.length > 512 || CONTROL.test(value)) return undefined;
  if (!SAFE_REFERENCE.test(value) || OPAQUE_HEX.test(value) || looksLikeSecret(value) || redactSecrets(value) !== value) return undefined;
  return value;
}

function safePointer(...segments: readonly (string | number)[]): string {
  const safe: string[] = [];
  for (const segment of segments) {
    const text = String(segment);
    if (typeof segment === "string" && safeReferenceDisplay(text) === undefined) return "/suppressed";
    safe.push(text.replaceAll("~", "~0").replaceAll("/", "~1"));
  }
  return `/${safe.join("/")}`;
}

/**
 * A deprecated seed offer owns the retirement of the id it curates (#754): the
 * config entry defaults to `active`, so the card is the authority that makes a
 * live reference fail closed, naming the retirement date and the substitute.
 */
function retiredSeedCard(ref: string | undefined): {
  readonly retiredAt?: string;
  readonly replacement?: string;
} | undefined {
  if (ref === undefined) return undefined;
  const safe = safeReferenceDisplay(ref);
  if (safe === undefined) return undefined;
  const slash = safe.indexOf("/");
  if (slash <= 0 || slash === safe.length - 1) return undefined;
  const entry = PROVIDER_CATALOG.find((item) => item.key === safe.slice(0, slash));
  const card = entry?.cards.find((item) => item.id === safe.slice(slash + 1));
  return card === undefined || card.status === "active" ? undefined : card;
}

function brokenMessage(input: ReferenceDescriptor & { readonly reason: ReferenceReason }): string {
  const ref = input.displayRef === undefined ? "value suppressed" : `"${input.displayRef}"`;
  const retired = input.kind === "model" ? retiredSeedCard(input.displayRef) : undefined;
  const retirement = retired === undefined
    ? ""
    : `${retired.retiredAt === undefined ? "" : `; retired on ${retired.retiredAt}`}` +
      `${retired.replacement === undefined ? "" : `; use ${retired.replacement}`}`;
  return `broken ${input.kind} reference ${ref} at ${input.source}#${input.pointer}: ${input.reason}; restore, switch, or migrate explicitly${retirement}`;
}

export class BrokenReferenceError extends ConfigError {
  declare readonly code: "broken_reference";
  readonly kind: ReferenceKind;
  readonly layer: ReferenceLayer;
  readonly source: string;
  readonly pointer: string;
  readonly displayRef: string | undefined;
  readonly executable: boolean;
  readonly reason: ReferenceReason;
  readonly actions = ["restore", "switch", "migrate"] as const;

  constructor(input: ReferenceDescriptor & { readonly reason: ReferenceReason }, _options?: ErrorOptions) {
    const displayRef = input.displayRef === undefined ? undefined : safeReferenceDisplay(input.displayRef);
    const safe = { ...input, displayRef };
    super(brokenMessage(safe), "broken_reference" satisfies ConfigErrorCode);
    this.name = "BrokenReferenceError";
    this.kind = input.kind;
    this.layer = input.layer;
    this.source = input.source;
    this.pointer = input.pointer;
    this.displayRef = displayRef;
    this.executable = input.executable;
    this.reason = input.reason;
    // Arbitrary causes are deliberately not retained: their messages and serialization are not governed DTOs.
  }
}

function readLayer(path: string, layer: "project" | "global"): ReferenceSourceLayer {
  const raw = loadConfigRaw(path);
  const value = canonicalizeConfigAliases(inspectConfigDocument(raw, { source: path }).document);
  assertLayerSchema(value);
  return { layer, source: path, value };
}

/** Reads only the known project/global/store files; it never resolves credentials or reads arbitrary references. */
export function readReferenceSources(options: ReadReferenceSourcesOptions): ReferenceSourceSet {
  const env = { ...process.env, ...options.env };
  const project = !existsSync(options.configPath)
    ? undefined
    : readLayer(options.configPath, "project");
  if (project === undefined && options.allowMissing !== true) {
    throw new ConfigError(`configuration not found: "${options.configPath}"`);
  }
  const useGlobal = env.ASTRO_NO_GLOBAL_CONFIG !== "1" && options.noGlobalConfig !== true;
  const globalPath = globalConfigPath(env);
  const global = useGlobal && existsSync(globalPath) ? readLayer(globalPath, "global") : undefined;
  const legacyPath = join(astroHomePath(env), "providers.json");
  const hasLegacy = useGlobal && global === undefined && existsSync(legacyPath);
  const store = global !== undefined
    ? profileStoreFromConfig(global.source)
    : hasLegacy ? loadProfileStore(legacyPath) : { version: 1 as const, profiles: [] };
  const storeSource = global?.source ?? legacyPath;
  const ignoreStoredSelection = options.ignoreStoredSelection === true;
  const effective = resolveEffectiveConfig({
    ...(project === undefined ? {} : { project: project.value }),
    ...(global === undefined ? {} : { global: global.value }),
    projectPath: options.configPath,
    store,
    storeSource,
    ...(options.provider === undefined ? {} : { providerFlag: options.provider }),
    ...(ignoreStoredSelection ? { ignoreStoredSelection: true } : {}),
    ...(options.selectedModel === undefined ? {} : { selectedModel: options.selectedModel }),
    deferReferenceErrors: true,
    env,
  });
  return effective.references.sources;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return isPlainObject(value) ? value : undefined;
}

function modelKey(value: unknown): string | undefined {
  const entry = record(value);
  return typeof entry?.provider === "string" && typeof entry.id === "string"
    ? `${entry.provider}/${entry.id}`
    : undefined;
}

function providerOf(ref: string, providers: Record<string, unknown>): string | undefined {
  return Object.keys(providers).sort((a, b) => b.length - a.length).find((name) => ref.startsWith(`${name}/`))
    ?? ref.split("/")[0];
}

/** Pure, synchronous inventory over the already readable layers. */
export function inventoryReferences(sources: ReferenceSourceSet): ReferenceInventory {
  const project = sources.project?.value;
  const global = sources.global?.value;
  const merged = mergeConfigLayers(global ?? {}, project ?? {});
  const storeProviders: Record<string, unknown> = {};
  const storeModels: unknown[] = [];
  if (sources.store?.includeProviders === true) {
    const store = sources.store.value;
    if (Array.isArray(store.profiles)) {
      for (const raw of store.profiles) {
        const profile = record(raw);
        if (typeof profile?.id !== "string") continue;
        const { models: profileModels, ...provider } = profile;
        storeProviders[profile.id] = provider;
        if (Array.isArray(profileModels)) {
          for (const model of profileModels) {
            const entry = record(model);
            if (entry !== undefined) storeModels.push({ ...entry, provider: profile.id });
          }
        }
      }
    } else {
      Object.assign(storeProviders, record(store.providers) ?? {});
      if (Array.isArray(store.models)) storeModels.push(...store.models);
    }
  }
  const providers = { ...storeProviders, ...(sources.runtime?.providers ?? {}), ...(record(merged.providers) ?? {}) };
  const runtimeModels = mergeModelLayers(storeModels, sources.runtime?.models ?? []);
  const models = mergeModelLayers(runtimeModels, Array.isArray(merged.models) ? merged.models : []);
  const modelByKey = new Map(models.flatMap((entry) => {
    const key = modelKey(entry);
    return key === undefined ? [] : [[key, entry] as const];
  }));
  const pools = record(merged.modelPool) ?? {};
  const agent = record(merged.agent) ?? {};
  const agents = record(merged.agents) ?? {};
  const selection = sources.selection;
  const selectedAgentName = selection.selectedAgent
    ?? (typeof agent.entryAgent === "string" ? agent.entryAgent : "planner");
  const selectedAgent = selection.selectedAgent === undefined ? agent : record(agents[selectedAgentName]) ?? {};
  const mainPoolName = typeof agent.profile === "string" ? agent.profile : undefined;
  const mainPool = mainPoolName === undefined ? undefined : record(pools[mainPoolName]);
  const profileName = typeof selectedAgent.profile === "string" ? selectedAgent.profile : undefined;
  const hasExplicitTarget = selection.selectedAgent !== undefined
    && (typeof selectedAgent.model === "string" || profileName !== undefined);
  const inheritedModel = selection.selectedAgent !== undefined && !hasExplicitTarget && selection.composedModel !== undefined
    ? selection.composedModel
    : typeof agent.model === "string" ? agent.model
    : typeof mainPool?.model === "string" ? mainPool.model : undefined;
  const selectedPool = profileName === undefined ? undefined : record(pools[profileName]);
  const declaredModel = typeof selectedAgent.model === "string"
    ? selectedAgent.model
    : typeof selectedPool?.model === "string" ? selectedPool.model : inheritedModel;
  const projectProvider = declaredModel === undefined ? undefined : providerOf(declaredModel, providers);
  const activeProfileId = typeof sources.store?.value.activeProfileId === "string"
    ? sources.store.value.activeProfileId
    : undefined;
  const override = selection.selectedAgent === undefined
    ? selection.providerFlag ?? selection.envProvider
      ?? (selection.ignoreStoredSelection || profileName !== undefined ? undefined : activeProfileId)
    : undefined;
  const selectedProvider = override
    ?? (selection.selectedAgent !== undefined && !hasExplicitTarget ? selection.composedProvider ?? projectProvider : projectProvider);
  const currentId = declaredModel !== undefined && projectProvider !== undefined
    ? declaredModel.slice(projectProvider.length + 1)
    : undefined;
  const candidates = models.filter((entry) => record(entry)?.provider === selectedProvider);
  const active = candidates.filter((entry) => (record(entry)?.status ?? "active") === "active");
  const chosen = active.find((entry) => record(entry)?.id === currentId)
    ?? active[0]
    ?? candidates.find((entry) => record(entry)?.id === currentId)
    ?? candidates[0];
  const selectedModel = (selection.selectedAgent === undefined ? selection.selectedModel : undefined)
    ?? (profileName !== undefined || selectedProvider === projectProvider ? declaredModel : undefined)
    ?? (chosen === undefined && selectedProvider !== undefined ? `${selectedProvider}/${currentId ?? ""}` : modelKey(chosen));

  const customModel = selection.selectedAgent === undefined && selection.selectedModel !== undefined;
  const selectedModels = new Set<string>(selectedModel === undefined ? [] : [selectedModel]);
  const selectedProfiles = new Set<string>();
  const addProfile = (name: string): void => {
    if (selectedProfiles.has(name)) return;
    selectedProfiles.add(name);
    const pool = record(pools[name]);
    if (typeof pool?.model === "string") selectedModels.add(pool.model);
    if (Array.isArray(pool?.fallback)) {
      for (const target of pool.fallback) if (typeof target === "string") addProfile(target);
    }
  };
  if (!customModel && profileName !== undefined) addProfile(profileName);
  const selectedNamedAgent = record(agents[selectedAgentName]);
  if (!customModel && selectedNamedAgent !== undefined) {
    if (typeof selectedNamedAgent.profile === "string") addProfile(selectedNamedAgent.profile);
    if (typeof selectedNamedAgent.model === "string") selectedModels.add(selectedNamedAgent.model);
    const routing = record(selectedNamedAgent.modelRouting);
    for (const key of ["cheapModel", "strongModel"] as const) {
      const ref = routing?.[key];
      if (typeof ref === "string") selectedModels.add(ref);
    }
  }
  const selectedProviders = new Set<string>(selectedProvider === undefined ? [] : [selectedProvider]);
  for (const ref of selectedModels) {
    const provider = providerOf(ref, providers);
    if (provider !== undefined) selectedProviders.add(provider);
  }
  const visiting = new Set<string>();
  const addProviderChain = (name: string): void => {
    if (visiting.has(name)) return;
    visiting.add(name);
    selectedProviders.add(name);
    const provider = record(providers[name]);
    if (Array.isArray(provider?.fallback)) {
      for (const target of provider.fallback) if (typeof target === "string") addProviderChain(target);
    }
  };
  for (const name of [...selectedProviders]) addProviderChain(name);

  const descriptors: ReferenceDescriptor[] = [];
  const push = (input: {
    kind: ReferenceKind; layer: ReferenceLayer; source: string; pointer: string;
    value?: string; executable: boolean; reason?: ReferenceReason;
  }): void => {
    const displayRef = input.value === undefined ? undefined : safeReferenceDisplay(input.value);
    descriptors.push(Object.freeze({
      kind: input.kind,
      layer: input.layer,
      source: input.source,
      pointer: input.pointer,
      displayRef,
      executable: input.executable,
      ...(input.reason === undefined ? {} : { reason: input.reason }),
    }));
  };
  const modelReason = (ref: string): ReferenceReason | undefined => {
    const entry = record(modelByKey.get(ref));
    if (entry === undefined) return "missing";
    if ((entry.status ?? "active") !== "active") return "inactive";
    return retiredSeedCard(ref) === undefined ? undefined : "inactive";
  };
  const providerReason = (name: string): ReferenceReason | undefined => Object.hasOwn(providers, name) ? undefined : "missing";
  const profileReason = (name: string): ReferenceReason | undefined => Object.hasOwn(pools, name) ? undefined : "missing";
  const providerShadowed = (layer: ReferenceSourceLayer, name: string): boolean =>
    (layer.layer === "global" && record(project?.providers)?.[name] !== undefined)
    || (layer.layer === "store" && record(merged.providers)?.[name] !== undefined);
  const modelShadowed = (layer: ReferenceSourceLayer, key: string): boolean =>
    (layer.layer === "global" && (Array.isArray(project?.models) ? project.models : []).some((entry) => modelKey(entry) === key))
    || (layer.layer === "store" && (Array.isArray(merged.models) ? merged.models : []).some((entry) => modelKey(entry) === key));

  const layers = [sources.global, sources.project].filter((layer): layer is ReferenceSourceLayer => layer !== undefined);
  for (const layer of layers) {
    const raw = layer.value;
    const main = record(raw.agent);
    const mainShadowed = layer.layer === "global" && (record(project?.agent)?.model !== undefined || record(project?.agent)?.profile !== undefined);
    if (typeof main?.model === "string") {
      push({ kind: "model", layer: layer.layer, source: layer.source, pointer: safePointer("agent", "model"), value: main.model,
        executable: !mainShadowed && selection.selectedAgent === undefined && selectedModel === main.model, reason: modelReason(main.model) });
    }
    if (typeof main?.profile === "string") {
      push({ kind: "profile", layer: layer.layer, source: layer.source, pointer: safePointer("agent", "profile"), value: main.profile,
        executable: !mainShadowed && selection.selectedAgent === undefined && !customModel && selectedProfiles.has(main.profile), reason: profileReason(main.profile) });
    }
    const named = record(raw.agents) ?? {};
    for (const [name, value] of Object.entries(named)) {
      const entry = record(value);
      if (entry === undefined || name === "maxActive") continue;
      const shadowed = layer.layer === "global" && record(record(project?.agents)?.[name]) !== undefined;
      const executable = !shadowed && !customModel && name === selectedAgentName;
      if (typeof entry.model === "string") {
        push({ kind: "model", layer: layer.layer, source: layer.source, pointer: safePointer("agents", name, "model"), value: entry.model,
          executable, reason: modelReason(entry.model) });
      }
      if (typeof entry.profile === "string") {
        push({ kind: "profile", layer: layer.layer, source: layer.source, pointer: safePointer("agents", name, "profile"), value: entry.profile,
          executable: executable && selectedProfiles.has(entry.profile), reason: profileReason(entry.profile) });
      }
      const routing = record(entry.modelRouting);
      for (const key of ["cheapModel", "strongModel"] as const) {
        const ref = routing?.[key];
        if (typeof ref === "string") push({ kind: "model", layer: layer.layer, source: layer.source,
          pointer: safePointer("agents", name, "modelRouting", key), value: ref, executable, reason: modelReason(ref) });
      }
    }
    const rawPools = record(raw.modelPool) ?? {};
    for (const [name, value] of Object.entries(rawPools)) {
      const pool = record(value);
      const shadowed = layer.layer === "global" && record(project?.modelPool)?.[name] !== undefined;
      const executable = !shadowed && selectedProfiles.has(name);
      if (typeof pool?.model === "string") push({ kind: "model", layer: layer.layer, source: layer.source,
        pointer: safePointer("modelPool", name, "model"), value: pool.model, executable, reason: modelReason(pool.model) });
      if (Array.isArray(pool?.fallback)) {
        pool.fallback.forEach((target, index) => {
          if (typeof target === "string") push({ kind: "profile", layer: layer.layer, source: layer.source,
            pointer: safePointer("modelPool", name, "fallback", index), value: target, executable, reason: profileReason(target) });
        });
      }
    }
    if (Array.isArray(raw.models)) {
      raw.models.forEach((value, index) => {
        const entry = record(value);
        if (typeof entry?.provider !== "string") return;
        const key = modelKey(entry);
        push({ kind: "provider", layer: layer.layer, source: layer.source, pointer: safePointer("models", index, "provider"),
          value: entry.provider, executable: key !== undefined && selectedModels.has(key) && !modelShadowed(layer, key),
          reason: providerReason(entry.provider) });
      });
    }
    const rawProviders = record(raw.providers) ?? {};
    for (const [name, value] of Object.entries(rawProviders)) {
      const provider = record(value);
      const executable = selectedProviders.has(name) && !providerShadowed(layer, name);
      if (Array.isArray(provider?.fallback)) {
        provider.fallback.forEach((target, index) => {
          if (typeof target === "string") push({ kind: "provider", layer: layer.layer, source: layer.source,
            pointer: safePointer("providers", name, "fallback", index), value: target, executable, reason: providerReason(target) });
        });
      }
      for (const field of ["credentialRef", "credentialsPath"] as const) {
        const ref = provider?.[field];
        if (typeof ref === "string") push({ kind: "credential", layer: layer.layer, source: layer.source,
          pointer: safePointer("providers", name, field), value: ref, executable });
      }
    }
  }
  if (sources.store?.includeProviders === true) {
    const store = sources.store;
    if (Array.isArray(store.value.profiles)) {
      store.value.profiles.forEach((value, profileIndex) => {
        const profile = record(value);
        if (typeof profile?.id !== "string") return;
        const executable = selectedProviders.has(profile.id) && !providerShadowed(store, profile.id);
        for (const field of ["credentialRef", "credentialsPath"] as const) {
          const ref = profile[field];
          if (typeof ref === "string") push({ kind: "credential", layer: "store", source: store.source,
            pointer: safePointer("profiles", profileIndex, field), value: ref, executable });
        }
        if (Array.isArray(profile.fallback)) {
          profile.fallback.forEach((target, index) => {
            if (typeof target === "string") push({ kind: "provider", layer: "store", source: store.source,
              pointer: safePointer("profiles", profileIndex, "fallback", index), value: target, executable, reason: providerReason(target) });
          });
        }
      });
    } else {
      const rawProviders = record(store.value.providers) ?? {};
      for (const [name, value] of Object.entries(rawProviders)) {
        const provider = record(value);
        const executable = selectedProviders.has(name) && !providerShadowed(store, name);
        for (const field of ["credentialRef", "credentialsPath"] as const) {
          const ref = provider?.[field];
          if (typeof ref === "string") push({ kind: "credential", layer: "store", source: store.source,
            pointer: safePointer("providers", name, field), value: ref, executable });
        }
        if (Array.isArray(provider?.fallback)) {
          provider.fallback.forEach((target, index) => {
            if (typeof target === "string") push({ kind: "provider", layer: "store", source: store.source,
              pointer: safePointer("providers", name, "fallback", index), value: target, executable, reason: providerReason(target) });
          });
        }
      }
      if (Array.isArray(store.value.models)) {
        store.value.models.forEach((value, index) => {
          const entry = record(value);
          if (typeof entry?.provider !== "string") return;
          const key = modelKey(entry);
          push({ kind: "provider", layer: "store", source: store.source, pointer: safePointer("models", index, "provider"),
            value: entry.provider, executable: key !== undefined && selectedModels.has(key) && !modelShadowed(store, key),
            reason: providerReason(entry.provider) });
        });
      }
    }
  }
  if (activeProfileId !== undefined && sources.store !== undefined) {
    const executable = selection.selectedAgent === undefined && !selection.ignoreStoredSelection && profileName === undefined
      && selection.providerFlag === undefined && selection.envProvider === undefined;
    push({ kind: "profile", layer: "store", source: sources.store.source, pointer: "/activeProfileId",
      value: activeProfileId, executable, reason: providerReason(activeProfileId) });
  }
  if (selectedModel !== undefined && modelReason(selectedModel) !== undefined) {
    const safe = safeReferenceDisplay(selectedModel);
    const covered = descriptors.some((entry) => entry.executable && entry.kind === "model"
      && entry.displayRef === safe && entry.reason !== undefined);
    if (!covered) {
      const source = sources.project ?? sources.global ?? sources.store;
      if (source !== undefined) push({ kind: "model", layer: source.layer, source: source.source,
        pointer: safePointer("agent", "model"), value: selectedModel, executable: true, reason: modelReason(selectedModel) });
    }
  }
  return Object.freeze({ sources, descriptors: Object.freeze(descriptors), selectedProvider, selectedModel });
}

export function assertExecutableReferences(input: Pick<ReferenceInventory, "descriptors">): void {
  for (const descriptor of input.descriptors) {
    if (descriptor.executable && descriptor.reason !== undefined) {
      throw new BrokenReferenceError({ ...descriptor, reason: descriptor.reason });
    }
  }
}
