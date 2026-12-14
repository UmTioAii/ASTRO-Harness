/** CRUD de perfis de provider: store global + visão do projeto, com guardas. */
import { join, resolve } from "node:path";
import { DEFAULT_PATHS, isPlainObject, type AstroConfig, type ProviderConfig } from "../core/config";
import { globalConfigPath } from "../astro-home";
import { activeLocks } from "../agent-lock";
import { Auditor } from "../audit";
import { withFileLock } from "../file-lock";
import { Ledger } from "../ledger";
import { Vault, vaultPath } from "../vault";
import {
  envProviderAllowed,
  envProviderClaimed,
  envProviderClaimedVars,
  envProviderSelector,
  loadGlobalConfig,
  loadGlobalProfileStore,
  loadProfileStore,
  profileFromEnv,
  profilesPath,
  referenceSourcesForRemoval,
  resolveEffectiveConfig,
  saveProfileStore,
  saveProfileStoreToConfig,
  type ProfileModel,
  type ProviderProfile,
  type ProviderSource,
  type ProviderStore,
} from "./profiles";
import type { RemovalSupport } from "./removal";
import { ProjectLayer } from "./project-layer";

export interface ProfileDraft {
  name: string;
  kind: string;
  baseUrl?: string;
  credentialRef?: string;
  credentialsPath?: string;
  quotaDomain?: string;
  headers?: Record<string, string>;
  models: ProfileModel[];
}

export interface ProfileView extends ProviderProfile {
  active: boolean;
  source: ProviderSource;
}

/** Escrita de perfil recusada porque a camada global está desligada (#459). */
export class GlobalStoreDisabledError extends Error {
  override name = "GlobalStoreDisabledError";
  readonly code = "global_store_disabled";
  constructor() {
    super("the global layer is off (--no-global-config); /provider does not save profiles");
  }
}

export interface ProfileManagerOptions {
  storePath?: string;
  project?: AstroConfig;
  /** The project directory: the removal's audit and ledger paths resolve against it (default: the process cwd). */
  cwd?: string;
  /** Providers and models declared in the project layer (without the ones inherited from `$ASTRO_HOME/config.json`). */
  projectRefs?: { providers: string[]; modelProviders: string[]; present?: boolean };
  /** Project config file: the removal reads its raw layer, never the merged config (#974). */
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  /** The run's `--provider` flag: aligns the active marker with the loader. */
  provider?: string;
}

/** Id reservado ao perfil efêmero de ambiente (#472). */
function reservedEnvId(id: string, env: NodeJS.ProcessEnv): boolean {
  // `env` é o id legado, sempre reservado. Os três conjuntos só reservam o id
  // quando estão em uso no ambiente; sem as variáveis, o perfil salvo não colide.
  return id === "env" || envProviderClaimed(id, env);
}

/**
 * Recusa por id reservado (#996): nomeia as variáveis do conjunto presentes no
 * ambiente e a saída — nunca os valores (I-03).
 */
function reservedIdMessage(id: string, env: NodeJS.ProcessEnv): string {
  const claimed = envProviderClaimedVars(id, env);
  const detail = claimed.length > 0
    ? ` (${claimed.join(" and ")} ${claimed.length === 1 ? "is" : "are"} set in this session); unset it or choose another name`
    : "; choose another name";
  return `"${id}" is reserved for the ephemeral environment profile${detail}`;
}

function slug(name: string): string {
  const normalized = name.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const id = normalized.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
  if (id === "") throw new Error("the provider name needs at least one letter or digit");
  return id;
}

function providerOfModel(modelRef: string, providers: Record<string, ProviderConfig>): string | undefined {
  return Object.keys(providers)
    .sort((a, b) => b.length - a.length)
    .find((name) => modelRef.startsWith(`${name}/`));
}

function projectReferences(
  project: AstroConfig,
  id: string,
  projectRefs: { providers: string[]; modelProviders: string[] },
): string | undefined {
  const uses = (modelRef: string): boolean => modelRef.startsWith(`${id}/`);
  if (uses(project.agent.model)) return "agent.model";
  for (const [name, agent] of Object.entries(project.agents ?? {})) {
    if (uses(agent.model)) return `agents.${name}.model`;
  }
  if (projectRefs.modelProviders.includes(id)) return "models[].provider";
  for (const [name, profile] of Object.entries(project.modelPool ?? {})) {
    if (uses(profile.model)) return `modelPool.${name}.model`;
  }
  for (const name of projectRefs.providers) {
    const provider = project.providers[name];
    if (provider !== undefined && (provider.fallback ?? []).includes(id)) return `providers.${name}.fallback`;
  }
  return undefined;
}

export class ProfileManager {
  readonly #storePath: string;
  readonly #storeInjected: boolean;
  readonly #project: AstroConfig | undefined;
  readonly #projectRefs: { providers: string[]; modelProviders: string[] };
  /** Project config file; the removal reads its raw layer (#974). */
  readonly #configPath: string;
  /** The project layer's presence: a vanished layer is unreadable, not absent (#974). */
  readonly #projectLayer: ProjectLayer;
  /** The project directory: the removal's audit and ledger paths resolve against it. */
  readonly #cwd: string;
  /** Providers declared by hand in the global layer (outside the store), so not editable. */
  #globalProviders: string[];
  readonly #env: NodeJS.ProcessEnv;
  readonly #provider: string | undefined;
  #store: ProviderStore;

  constructor(opts: ProfileManagerOptions = {}) {
    this.#env = opts.env ?? process.env;
    this.#project = opts.project;
    this.#projectRefs = opts.projectRefs ?? {
      providers: Object.keys(opts.project?.providers ?? {}),
      modelProviders: (opts.project?.models ?? []).map((model) => model.provider),
    };
    this.#cwd = opts.cwd ?? process.cwd();
    this.#configPath = opts.configPath ?? join(this.#cwd, "astro.config.json");
    // The raw layer read tells the tracker the project layer exists (#974): a layer
    // that vanishes right after that read is unreadable, not absent.
    this.#projectLayer = new ProjectLayer(this.#configPath, { present: opts.projectRefs?.present === true });
    this.#globalProviders = [];
    this.#provider = opts.provider;
    this.#storePath = opts.storePath ?? profilesPath(this.#env);
    this.#storeInjected = opts.storePath !== undefined;
    this.#store = this.#storeInjected ? loadProfileStore(this.#storePath) : loadGlobalProfileStore(this.#env);
    // #492: provider do store também mora no `config.json`; o guarda vale só para
    // os declarados à mão (sem modelo/perfil), que o CRUD não gerencia.
    this.#refreshGlobalProviders();
  }

  list(): ProfileView[] {
    this.#reload();
    const envProfile = this.#envProfile();
    const activeId = this.#activeProvider();
    const view = (profile: ProviderProfile, source: ProviderSource): ProfileView => ({
      ...profile,
      source,
      active: profile.id === activeId,
    });

    const result = new Map<string, ProfileView>();
    for (const name of this.#projectRefs.providers) {
      const provider = this.#project?.providers[name];
      if (provider === undefined) continue;
      result.set(name, view(this.#projectProfile(name, provider), "project"));
    }
    for (const profile of this.#store.profiles) {
      if (!result.has(profile.id)) result.set(profile.id, view(profile, "global"));
    }
    if (envProfile !== undefined && !result.has(envProfile.id)) {
      result.set(envProfile.id, view(envProfile, "env"));
    }
    return [...result.values()];
  }

  add(draft: ProfileDraft): ProfileView {
    this.#reload();
    const name = draft.name.trim();
    const id = slug(name);
    if (reservedEnvId(id, this.#env)) throw new Error(reservedIdMessage(id, this.#env));
    this.#assertNoConfigCollision(name);
    if (this.#store.profiles.some((profile) => profile.id === id)) {
      throw new Error(`a provider with this name already exists: "${name}"`);
    }
    const profile: ProviderProfile = { id, ...draft, name };
    this.#save({ ...this.#store, profiles: [...this.#store.profiles, profile] });
    return { ...profile, active: false, source: "global" };
  }

  edit(id: string, draft: ProfileDraft): ProfileView {
    this.#reload();
    this.#requireEditable(id);
    const index = this.#store.profiles.findIndex((profile) => profile.id === id);
    if (index < 0) throw new Error(`provider "${id}" does not exist in the store`);
    const name = draft.name.trim();
    // Renomear para o próprio id de um perfil salvo é permitido; criar um id
    // reservado pelo ambiente não é (#472).
    if (slug(name) !== id && reservedEnvId(slug(name), this.#env)) {
      throw new Error(reservedIdMessage(slug(name), this.#env));
    }
    this.#assertNoConfigCollision(name);
    const profile: ProviderProfile = { ...draft, id, name };
    const profiles = [...this.#store.profiles];
    profiles[index] = profile;
    this.#save({ ...this.#store, profiles });
    return { ...profile, active: this.#activeProvider() === id, source: "global" };
  }

  remove(id: string): void {
    this.#reload();
    this.#requireEditable(id);
    const index = this.#store.profiles.findIndex((profile) => profile.id === id);
    if (index < 0) throw new Error(`provider "${id}" does not exist in the store`);
    const reference = this.#project === undefined ? undefined : projectReferences(this.#project, id, this.#projectRefs);
    if (reference !== undefined) {
      throw new Error(`provider "${id}" is used by astro.config.json (${reference}); change the reference first`);
    }
    const { activeProfileId, ...rest } = this.#store;
    const profiles = this.#store.profiles.filter((profile) => profile.id !== id);
    this.#save(activeProfileId === id ? { ...rest, profiles } : { ...rest, profiles, activeProfileId });
  }

  /**
   * The presence tracker of the project layer (#974): the chat runtime shares it
   * with the session, so both know the same layer.
   */
  get projectLayer(): ProjectLayer { return this.#projectLayer; }

  /**
   * PL-5 (#668) add-compensation path, separate from the guarded interactive
   * removal: removes exactly the profile the failed transaction added, by id,
   * with no confirmation and no removal audit. Idempotent — a repeated call or
   * an unknown/ghost id is a no-op (`false`); unrelated profiles are preserved.
   */
  rollbackAddedProfile(id: string): boolean {
    this.#reload();
    if (!this.#store.profiles.some((profile) => profile.id === id)) return false;
    const { activeProfileId, ...rest } = this.#store;
    const profiles = this.#store.profiles.filter((profile) => profile.id !== id);
    this.#save(activeProfileId === id ? { ...rest, profiles } : { ...rest, profiles, activeProfileId });
    return true;
  }

  /**
   * PL-5 (#668): preflight input + guarded commit context for the TUI removal,
   * built from this manager's own layers. The project layer is read from the
   * raw config file, never from the merged config: a merged config makes a
   * global provider look like a project declaration and blocks its removal
   * (#974). A project file that this manager knows and is gone now is an
   * unreadable source, so the removal fails closed instead of losing the
   * project's references. The target lock is the global store lock,
   * fail-closed; audit/ledger default to the project's `paths` under the cwd.
   */
  removalSupport(target: string, mutate: () => void): RemovalSupport {
    const env = this.#env;
    const cwd = this.#cwd;
    const configPath = this.#configPath;
    const globalPath = globalConfigPath(env);
    const project = this.#project;
    const auditPath = resolve(cwd, project?.paths.audit ?? DEFAULT_PATHS.audit);
    const ledgerPath = resolve(cwd, project?.paths.ledger ?? DEFAULT_PATHS.ledger);
    return {
      input: {
        kind: "provider",
        target,
        configPath,
        env,
        run: "tui",
        vault: new Vault(vaultPath(env)),
        allowMissingProject: () => this.#projectLayer.allowMissing(),
      },
      context: {
        run: "tui",
        auditor: new Auditor(auditPath),
        isTurnActive: () => false,
        accountLocks: () => activeLocks(new Ledger(ledgerPath)).map((lock) => ({ accountRef: lock.accountRef })),
        readSources: () => referenceSourcesForRemoval({ configPath, env, allowMissing: this.#projectLayer.allowMissing() }),
        withTargetLock: (critical) => withFileLock(`${globalPath}.lock`, critical),
        mutate,
      },
    };
  }

  /** The setup created the project layer after this manager was built: a later absence is unreadable (#974). */
  noteProjectLayer(): void {
    this.#projectLayer.markPresent();
  }

  use(id: string): ProviderProfile {
    this.#reload();
    this.#requireEditable(id);
    if (this.#project?.agent.profile !== undefined) {
      throw new Error("agent.profile takes precedence; adjust the profile in astro.config.json");
    }
    if (this.#env.ASTRO_PROVIDER !== undefined && this.#env.ASTRO_PROVIDER !== "") {
      throw new Error("ASTRO_PROVIDER is defined in this session; remove it to save the active one");
    }
    const profile = this.#store.profiles.find((item) => item.id === id);
    if (profile === undefined) throw new Error(`provider "${id}" does not exist in the store`);
    this.#save({ ...this.#store, activeProfileId: id });
    return profile;
  }

  #assertNoConfigCollision(name: string): void {
    const wanted = slug(name);
    for (const key of this.#projectRefs.providers) {
      if (key === name || slug(key) === wanted) {
        throw new Error(`provider "${name}" is defined in astro.config.json; edit the file`);
      }
    }
    for (const key of this.#globalProviders) {
      if (key === name || slug(key) === wanted) {
        throw new Error(
          `provider "${name}" is defined in "${globalConfigPath(this.#env)}"; edit the file`,
        );
      }
    }
  }

  #activeProvider(): string | undefined {
    const envProfile = this.#envProfile();
    try {
      return resolveEffectiveConfig({
        ...(this.#project === undefined ? {} : { project: this.#project }),
        store: this.#store,
        ...(envProfile === undefined ? {} : { envProfile }),
        ...(this.#provider === undefined ? {} : { providerFlag: this.#provider }),
        env: this.#env,
      }).activeProvider;
    } catch {
      return undefined;
    }
  }

  #reload(): void {
    // #492: a mesma fonte da escrita (`config.json` depois do import de #459).
    this.#store = this.#storeInjected ? loadProfileStore(this.#storePath) : loadGlobalProfileStore(this.#env);
    this.#refreshGlobalProviders();
  }

  /** Lista providers da camada global que não pertencem ao store (declarados à mão). */
  #refreshGlobalProviders(): void {
    const global = this.#env.ASTRO_NO_GLOBAL_CONFIG === "1" ? undefined : loadGlobalConfig(this.#env);
    const declared = global !== undefined && isPlainObject(global.providers) ? Object.keys(global.providers) : [];
    const storeIds = new Set(this.#store.profiles.map((profile) => profile.id));
    this.#globalProviders = declared.filter((id) => !storeIds.has(id));
  }

  /** Variável de credencial presente no env desta execução. */
  credentialPresent(name: string): boolean {
    const value = this.#env[name];
    return value !== undefined && value.trim() !== "";
  }

  /**
   * Perfil efêmero que a resolução usaria (#472). As camadas e o store que já
   * resolvem provider + modelo o dispensam; `ASTRO_PROVIDER` explícito ainda vale.
   */
  #envProfile(): ProviderProfile | undefined {
    if (!envProviderAllowed({ project: this.#project, store: this.#store }) && envProviderSelector(this.#env) === undefined) {
      return undefined;
    }
    return profileFromEnv(this.#env);
  }

  #requireEditable(id: string): void {
    if (this.#projectRefs.providers.includes(id)) {
      throw new Error(`provider "${id}" is defined in astro.config.json; edit the file`);
    }
    if (this.#globalProviders.includes(id)) {
      throw new Error(`provider "${id}" is defined in "${globalConfigPath(this.#env)}"; edit the file`);
    }
    // Perfil salvo com o mesmo id do conjunto de ambiente continua editável; o
    // ambiente só ocupa id ausente (#472, revisão).
    if (this.#envProfile()?.id === id && !this.#store.profiles.some((profile) => profile.id === id)) {
      throw new Error(`profile "${id}" is ephemeral (env) and cannot be edited`);
    }
  }

  #projectProfile(name: string, provider: ProviderConfig): ProviderProfile {
    const config = provider as {
      name?: string;
      baseUrl?: string;
      credentialRef?: string;
      credentialsPath?: string;
      quotaDomain?: string;
      headers?: Record<string, string>;
    };
    const models = (this.#project?.models ?? [])
      .filter((model) => model.provider === name)
      .map((model) => ({ id: model.id, tags: model.tags, context: model.context }));
    return {
      id: name,
      // Rótulo opcional da camada (#492); sem ele, o id é o nome.
      name: typeof config.name === "string" && config.name !== "" ? config.name : name,
      kind: provider.kind,
      ...(config.baseUrl === undefined ? {} : { baseUrl: config.baseUrl }),
      ...(config.credentialRef === undefined ? {} : { credentialRef: config.credentialRef }),
      ...(config.credentialsPath === undefined ? {} : { credentialsPath: config.credentialsPath }),
      ...(config.quotaDomain === undefined ? {} : { quotaDomain: config.quotaDomain }),
      ...(config.headers === undefined ? {} : { headers: config.headers }),
      models,
    };
  }

  #save(store: ProviderStore): void {
    // Sem a camada global, a leitura é vazia (`readGlobalProfileStore`): gravar no
    // `providers.json` produziria um perfil que ninguém lê (#459).
    if (!this.#storeInjected && this.#env.ASTRO_NO_GLOBAL_CONFIG === "1") {
      throw new GlobalStoreDisabledError();
    }
    // #492: a leitura é `config.json`; a escrita vai para a mesma camada global.
    if (this.#storeInjected) saveProfileStore(store, this.#storePath);
    else saveProfileStoreToConfig(store, globalConfigPath(this.#env));
    this.#store = store;
  }
}
