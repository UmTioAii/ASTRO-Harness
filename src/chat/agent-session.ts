/** Chat session (T1): multi-turn over the same run; the UI only talks to this class. */
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { runTask, createProvider, shortTaskHash, type RunReport, type RunRuntime } from "../core/app";
import { TurnCredentialGuard } from "../providers/attempt";
import { throwIfAborted } from "../abort";
import type { SwapApprover } from "../approval";
import { Auditor } from "../audit";
import { budgetStatus, type BudgetDecider, type BudgetStatus } from "../budget";
import type { ToolApprover } from "../tools/executor";
import type { QuestionAsker } from "../tools/question";
import { TodoPlanStore } from "../tools/todo-write";
import type { TrustAsk } from "../trust";
import { canonicalFolder, TrustedFolders, trustStatePath } from "../trust";
import { isPlainObject, quotasForPreset, updateConfigPermissionsMode } from "../core/config";
import { updateConfigKnobs, type EditableConfigKey } from "../core/config-edit";
import { assertModeWithinGlobal } from "../config-overlay";
import type { AstroConfig } from "../core/config";
import { SANDBOX_DISABLED_WARNING } from "../tools/run-command";
import { configSummaryOf, type ConfigSummary } from "./config-summary";
import { assertCodexCredentialsPath } from "../providers/codex-auth";
import { CodexOAuthProvider } from "../providers/codex-oauth";
import type { CodexLoginStart } from "../providers/codex-login";
import { expandHomePath, startCodexLogin } from "../providers/codex-login";
import { saveCodexVault } from "../providers/codex-vault";
import { loadEffectiveConfig, loadGlobalConfig, providerIdentityFor, type ProviderSelection, type ProviderSource } from "../providers/profiles";
import type { ChatMessage, FetchLike, ImagePart } from "../providers/types";
import type { WindowsAcl } from "../attachments/acl";
import { AttachmentError, type AttachmentMeta, type LoadedAttachment } from "../attachments/model";
import { ArtifactStore, resolveArtifactRoot } from "../attachments/store";
import { prepareTurnAttachments, type AttachmentApprover } from "../attachments/turn";
import { effectiveOutputCap } from "../output-limit";
import { Registry, type ModelEntry } from "../core/registry";
import { catalogEntry, type CatalogEntry } from "../providers/catalog";
import { discoverProviderModels, type DiscoveredModel, type DiscoveryError } from "../providers/discovery";
import { mergeAvailableModels, type AvailableModel } from "../models/availability";
import { resolveCredentialValue } from "../credential-ref";
import type { ModelSource } from "../models/source";
import { Ledger } from "../ledger";
import { isPermissionMode, resolveAstroHome, resolvePermissionMode, type PermissionMode } from "../permissions";
import { canonicalize } from "../tools/paths";
import { readAgentsMd } from "../spawn";
import { DEFAULT_MEMORY_MAX_CHARS, loadMemory, memoryPrompt } from "../memory";
import { forceCompaction, recordCompactionSuccess } from "../compaction/breaker";
import { assertWithinQuota, quotaStatus, type QuotaStatus } from "../quota";
import { DEFAULT_SYSTEM_PROMPT, MaxTurnsError, safePrompt } from "../core/session";
import { guardContext } from "./context-guard";
import { isFatalSessionError } from "./session-errors";
import type { ProviderUsage } from "./usage";
import { filterSubagentMessages } from "../subagents/persistence";
import { createParentDriver, type ParentDriver } from "../subagents/delivery";
import type { ParentSubagentHandle, SubagentRuntime } from "../subagents/runtime";
import { runHealthCheck, testProvider as probeProvider, type HealthCheck, type HealthReport } from "../health";
import { boundHookToolResult, emitHook, sanitizeHookMessage, sanitizeHookText, type SessionMessageHook, type SessionToolResultHook } from "./hooks";
import type { TurnObserver } from "./turn-events";
import { assertExecutableReferences, inventoryReferences, readReferenceSources } from "../providers/references";
import type { RemovalSupport } from "../providers/removal";
import { globalConfigPath } from "../astro-home";
import { activeLocks } from "../agent-lock";
import { withFileLock } from "../file-lock";
import { Vault, vaultPath } from "../vault";
import { ProjectLayer } from "../providers/project-layer";

export interface AgentSessionOptions {
  configPath: string;
  cwd?: string;
  env?: Record<string, string | undefined>;
  /** Modelo inicial `provider/id`; default `agent.model` da config. */
  model?: string;
  /** Provider ativo (`--provider`); ausente usa store/env/agent.model. */
  provider?: string;
  /** Tolerar config ausente e usar as tools padrão sob `ask` (primeiro run). */
  allowMissingConfig?: boolean;
  /**
   * The project layer's presence tracker, shared with the profile manager (#974):
   * both must know the same layer, whatever the read order.
   */
  projectLayer?: ProjectLayer;
  systemPrompt?: string;
  /** Decisores interativos (TTY); ausentes mantêm pending/non-interactive. */
  approveSwap?: SwapApprover;
  onBudgetExceeded?: BudgetDecider;
  /** Aprovação de tool/file no modo `ask` (PERM-04, #265); ausente = fail-closed. */
  approveTool?: ToolApprover;
  /** Pergunta de trust da pasta no 1º open (I-11, #267); ausente = não interativo. */
  trustAsk?: TrustAsk;
  /** Q4 (#838): interactive asker for the `question` tool (the TUI panel); absent = empty answers. */
  questionAsk?: QuestionAsker;
  /** Injeção para testes do login device (sem rede real). */
  fetchLike?: FetchLike;
  /** `allow-critical` da CLI (ADR-0027 slice 5a): vai a cada runTask da sessão. */
  allowCritical?: readonly string[];
  /** `allow-sensitive` da CLI (ADR-0027): promove normal para sensitive no gate/read_file. */
  allowSensitive?: readonly string[];
  /** Raiz do artifact store de imagens (ADR-0026); ausente usa env/`$ASTRO_HOME/attachments`. */
  artifactRoot?: string;
  /** Injeção de testes para a privacidade da raiz (ADR-0026); nunca via env (I-03/I-11). */
  artifactCheckPrivate?: (path: string) => boolean;
  /** Injeção de testes para o endurecimento win32 da raiz; ausente usa o real. */
  artifactHardenPrivate?: (path: string) => WindowsAcl;
  /** Observador opcional de mensagem persistida (#367); sem consumidor neste slice. */
  onMessage?: SessionMessageHook;
  /** Observador opcional de resultado de tool (#367); sem consumidor neste slice. */
  onToolResult?: SessionToolResultHook;
  /**
   * Task 9 (#773, spec §5): process-local subagent runtime. Each `clear`/`resume`
   * closes the old parent epoch (cancelling children, invalidating pending
   * deliveries) and restarts it without reconstructing the session. Optional
   * and inert until Task 10 composition.
   */
  subagents?: SubagentRuntime;
}

/** Opções de um turno de chat: anexos carregados e aprovador explícito de imagem. */
export interface SendTurnOptions {
  attachments?: readonly LoadedAttachment[];
  approveAttachment?: AttachmentApprover;
  /** Live turn observer (#600); absent = no event stream. */
  observer?: TurnObserver;
}

/** Task 10 (#805, spec §5): one parent epoch = runtime handle + its serializing driver. */
interface SubagentEpoch {
  readonly handle: ParentSubagentHandle;
  readonly driver: ParentDriver<SubmitTurnOptions>;
}

/**
 * #859: `close()` during a turn is bounded. The session aborts its own turn
 * signal, so the drain normally settles on the next poll (≤ `TURN_CLOSE_POLL_MS`
 * after the turn's `finally`); the bound only exists so a turn that ignores the
 * abort — a pending approval, a provider that never reads the signal — cannot
 * hang the exit.
 */
const TURN_CLOSE_DRAIN_MS = 5_000;
/** Poll interval of the bounded drain; small enough to be invisible to a user. */
const TURN_CLOSE_POLL_MS = 25;

/**
 * #859: a cancelled turn is the abort itself, not a provider failure that lands
 * while the signal is already aborted. Walks the `cause` chain because `runTask`
 * re-wraps the abort error.
 */
function isCancellation(error: unknown, signal: AbortSignal): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
    if (current === signal.reason || current.name === "AbortError") return true;
    current = current.cause;
  }
  return false;
}

/** Options of a driver-serialized user turn (`AgentSession.submit`). */
interface SubmitTurnOptions {
  signal?: AbortSignal;
  turn?: SendTurnOptions;
  capture?: (result: TurnResult) => void;
  /** Receives the original turn error before the driver closes it. */
  onError?: (error: unknown) => void;
}

export interface ProviderInfo {
  name: string;
  kind: string;
  credentialRef?: string;
  quotaDomain: string;
  models: string[];
}

/** Metadados de um modelo ativo para o seletor da TUI (#227). */
export interface ModelInfo {
  ref: string;
  provider: string;
  id: string;
  tags: string[];
  context: number;
  status: string;
  price?: { inputPerM: number; outputPerM: number; fonte: string; verificado: boolean };
  /** Where the model came from (#921); absent on older callers means config. */
  source?: ModelSource;
}

/** Result of `refreshModels()` (#921); errors are typed codes and `skipped` marks a busy session. */
export interface RefreshModelsResult {
  /** Ids that were not discovered before; a stable list reports 0 on the next run. */
  added: number;
  errors: Array<{ provider: string; error: DiscoveryError }>;
  /** Set when a turn holds the session: no discovery ran and the list is unchanged. */
  skipped?: "turn_in_progress";
}

export interface TurnResult {
  final: string;
  model: string;
  steps: number;
  /** Tokens do turno e acumulados da sessão. */
  tokensIn: number;
  tokensOut: number;
  costUsd: number | null;
  totalTokensIn: number;
  totalTokensOut: number;
  totalCostUsd: number | null;
  contextTokens: number;
  contextLimit: number;
  contextRatio: number;
  warning: boolean;
  trimmed: boolean;
  /** PL-7 (#668): ordered `provider/id` refs that actually served this turn's primary completions; `model` stays the requested base model. */
  servedModels: string[];
}

interface TurnSnapshot extends RunRuntime {
  modelRef: string;
  config: AstroConfig;
  auditPath: string;
  ledgerPath: string;
  imageStore: ArtifactStore | undefined;
}

export interface SessionSnapshot {
  id: string;
  startedAt: string;
  model: string;
  messages: ChatMessage[];
  turns: number;
  /** Rounds executed in the session (#594); absent in sessions stored before this field existed. */
  rounds?: number;
  /** Effective profile (#594); Default shows no counters. */
  preset?: "default" | "control";
  tokensIn: number;
  tokensOut: number;
  costUsd: number | null;
  /** Sessão de origem quando o histórico foi retomado de um arquivo. */
  resumedFrom?: { id: string; startedAt: string };
  /** Cadeia de sessões retomadas, do mais antigo ao mais novo (ADR-0010/#392). */
  lineage?: string[];
}

function resolvePath(cwd: string, path: string): string {
  return isAbsolute(path) ? path : resolve(cwd, path);
}

/** I-03/#392: imagem é runtime-only; o histórico persistível guarda só `ref`/`hash`. */
function withoutImages(message: ChatMessage): ChatMessage {
  const { images: _images, ...rest } = message;
  return rest;
}

/** Refs de imagem presentes nas mensagens (para o GC preservar o turno atual). */
function imageRefs(messages: readonly ChatMessage[]): string[] {
  return messages.flatMap((message) =>
    (message.attachments ?? [])
      .filter((attachment) => attachment.kind === "image" && attachment.ref !== undefined)
      .map((attachment) => attachment.ref!));
}

/** Sobe até achar `.git`; usado para não gravar credenciais dentro do repositório. */
function findGitRoot(start: string): string | undefined {
  let dir = resolve(start);
  while (true) {
    if (existsSync(join(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

export class AgentSession {
  readonly id = randomUUID();
  readonly startedAt = new Date().toISOString();
  readonly #configPath: string;
  /** The project layer's presence: a vanished layer is unreadable, not absent (#974). */
  readonly #projectLayer: ProjectLayer;
  readonly #cwd: string;
  readonly #env: Record<string, string | undefined> | undefined;
  readonly #artifactRoot: string;
  #config: AstroConfig;
  #providerSource: ProviderSource;
  #providerSelection: ProviderSelection;
  readonly #allowMissing: boolean;
  readonly #providerFlag: string | undefined;
  readonly #warnings: string[];
  #registry: Registry;
  /** Provenance of session-only models (#921); config models stay absent. */
  readonly #modelSources = new Map<string, ModelSource>();
  /** Latest discovered ids per provider; feeds `listAvailableModels` and the turn overlay. */
  readonly #discovered = new Map<string, readonly DiscoveredModel[]>();
  #auditPath: string;
  #ledger: Ledger;
  readonly #systemPrompt: string;
  readonly #approveSwap: SwapApprover | undefined;
  readonly #budgetDecider: BudgetDecider | undefined;
  readonly #approveTool: ToolApprover | undefined;
  readonly #trustAsk: TrustAsk | undefined;
  readonly #questionAsk: QuestionAsker | undefined;
  readonly #fetchLike: FetchLike | undefined;
  readonly #allowCritical: readonly string[] | undefined;
  readonly #allowSensitive: readonly string[] | undefined;
  readonly #artifactCheckPrivate: ((path: string) => boolean) | undefined;
  readonly #artifactHardenPrivate: ((path: string) => WindowsAcl) | undefined;
  readonly #onMessage: SessionMessageHook | undefined;
  readonly #onToolResult: SessionToolResultHook | undefined;
  #modelRef: string;
  #modelExplicit: boolean;
  #permissionMode: PermissionMode;
  #messages: ChatMessage[];
  #imageStoreInstance: { store: ArtifactStore; ttlDays: number; maxBytes: number } | undefined;
  #turns = 0;
  #steps = 0;
  #tokensIn = 0;
  #tokensOut = 0;
  #costUsd = 0;
  #costKnown = true;
  /** Modelos sem preço já avisados nesta sessão, entre turnos (#476). */
  #warnedNoPrice = new Set<string>();
  /** Plano do `todo_write` da sessão (#539): um runTask por turno, o mesmo store. */
  #todoPlans = new TodoPlanStore();
  #closed = false;
  #fatal = false;
  #busy = false;
  /** Single-flight guard for `refreshModels` (#921 slice 2c). */
  #refreshInFlight: Promise<RefreshModelsResult> | undefined;
  /** A refresh is running; blocks turns without making `close()` wait as if a turn ran. */
  #refreshing = false;
  /** Signal owner of the turn in flight; `close()` aborts it so the drain settles (#859). */
  #turnAbort: AbortController | undefined;
  /** Turns that ended in a real failure (not a cancellation); drives `run.completed.outcome`. */
  #failedTurns = 0;
  #resumedFrom: { id: string; startedAt: string } | undefined;
  #lineage: string[] = [];
  readonly #subagents: SubagentRuntime | undefined;
  /**
   * Task 10 (#805, spec §5): the live parent epoch — handle forwarded to every
   * `runTask` of the session plus the one parent driver that serializes user
   * turns and automatic wakes.
   */
  #subagentEpoch: SubagentEpoch | undefined;
  /** Serializes epoch restarts so concurrent clear/resume calls stay idempotent (#773). */
  #subagentLifecycle: Promise<void> = Promise.resolve();
  /** Memoized close; set synchronously so `send` rejects after `close()` starts. */
  #closePromise: Promise<void> | undefined;
  /** Observers of automatic wake turns (TUI/REPL rendering, #805). */
  readonly #wakeListeners = new Set<(result: TurnResult) => void>();

  constructor(opts: AgentSessionOptions) {
    this.#configPath = opts.configPath;
    this.#cwd = opts.cwd ?? process.cwd();
    this.#env = opts.env;
    this.#artifactRoot = resolveArtifactRoot({
      flag: opts.artifactRoot,
      env: opts.env,
      astroHome: resolveAstroHome(opts.env),
    });
    const effective = loadEffectiveConfig(opts.configPath, {
      ...(opts.env === undefined ? {} : { env: opts.env }),
      ...(opts.provider === undefined ? {} : { provider: opts.provider }),
      ...(opts.model === undefined ? {} : { selectedModel: opts.model }),
      allowMissing: opts.allowMissingConfig === true,
      deferReferenceErrors: true,
    });
    this.#config = effective.config;
    this.#warnings = effective.warnings;
    this.#allowMissing = opts.allowMissingConfig === true;
    // The effective config carries the project layer only when it was really read:
    // a layer that vanishes after this load is unreadable, not absent (#974).
    this.#projectLayer = opts.projectLayer ?? new ProjectLayer(opts.configPath, { present: effective.references.sources.project !== undefined });
    // This session's own read proves the layer exists: the shared tracker must know it.
    if (effective.references.sources.project !== undefined) this.#projectLayer.markPresent();
    this.#providerFlag = opts.provider;
    this.#registry = new Registry(this.#config);
    this.#hydrateCatalogModels();
    this.#auditPath = resolvePath(this.#cwd, this.#config.paths.audit);
    this.#ledger = new Ledger(resolvePath(this.#cwd, this.#config.paths.ledger), {
      warnedNoPrice: this.#warnedNoPrice,
    });
    const baseSystemPrompt = opts.systemPrompt ?? this.#config.agent.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
    // CMP-8: AGENTS.md entra no system do chat/TUI e sobrevive à compactação.
    // #532: a memória segue a mesma regra - lida no início da sessão, global
    // antes de project, já redigida e limitada por `memory.maxChars`.
    const memorySection = memoryPrompt(loadMemory({
      cwd: this.#cwd,
      ...(this.#env === undefined ? {} : { env: this.#env }),
      maxChars: this.memoryMaxChars(),
      memoryWriteAllowed: this.#config.agent.tools.includes("memory_write"),
    }));
    const projectInstructions = [readAgentsMd(this.#cwd), memorySection]
      .filter((part): part is string => part !== undefined && part.length > 0)
      .join("\n\n");
    this.#systemPrompt = projectInstructions.length === 0
      ? baseSystemPrompt
      : `${baseSystemPrompt}\n\n${projectInstructions}`;
    this.#approveSwap = opts.approveSwap;
    this.#budgetDecider = opts.onBudgetExceeded;
    this.#approveTool = opts.approveTool;
    this.#trustAsk = opts.trustAsk;
    this.#questionAsk = opts.questionAsk;
    this.#fetchLike = opts.fetchLike;
    this.#allowCritical = opts.allowCritical;
    this.#allowSensitive = opts.allowSensitive;
    this.#artifactCheckPrivate = opts.artifactCheckPrivate;
    this.#artifactHardenPrivate = opts.artifactHardenPrivate;
    this.#onMessage = opts.onMessage;
    this.#onToolResult = opts.onToolResult;
    if (this.#config.tools?.run_command?.sandbox === false) this.#warnings.push(SANDBOX_DISABLED_WARNING);
    this.#modelRef = opts.model ?? this.#config.agent.model;
    this.#modelExplicit = opts.model !== undefined;
    assertExecutableReferences(effective.references);
    // Modo inicial idêntico ao do run (app.ts lê só process.env, nunca o env injetado):
    // process.env.ASTRO_PERMISSION_MODE > config > ask (D-24, #270); /mode troca depois (#271).
    this.#permissionMode = resolvePermissionMode(process.env.ASTRO_PERMISSION_MODE, this.#config.permissions.mode);
    const usedProvider = this.#registry.require(this.#modelRef).provider; // falha cedo com modelo inexistente
    const identity = providerIdentityFor(effective, usedProvider);
    this.#providerSource = identity.providerSource;
    this.#providerSelection = identity.providerSelection;
    this.#messages = [{ role: "system", content: this.#systemPrompt }];
    this.#subagents = opts.subagents;
    try {
      this.#openSubagentEpoch();
    } catch {
      // Inert hook: a refused epoch (cap/closing) never breaks the session.
      this.#subagentEpoch = undefined;
    }
    this.#append("run.started", {
      session: true,
      model: this.modelName(),
      providerSource: this.#providerSource,
      providerSelection: this.#providerSelection,
    });
  }

  #captureTurn(): TurnSnapshot {
    const effective = loadEffectiveConfig(this.#configPath, {
      ...(this.#env === undefined ? {} : { env: this.#env }),
      ...(this.#providerFlag === undefined ? {} : { provider: this.#providerFlag }),
      selectedModel: this.#modelRef,
      allowMissing: this.#allowMissing,
      deferReferenceErrors: true,
    });
    const config = effective.config;
    const registry = new Registry(config);
    this.#hydrateCatalogModels(registry, config);
    this.#hydrateDiscoveredModels(registry, config);
    const modelRef = this.#modelRef;
    const sessionModels = [...this.#modelSources.keys()].flatMap((ref) => {
      const model = registry.get(ref);
      return model === undefined
        ? []
        : [{ provider: model.provider, id: model.id, status: model.status, tags: model.tags, context: model.context }];
    });
    const runtime = effective.references.sources.runtime;
    const references = sessionModels.length === 0
      ? effective.references
      : inventoryReferences({
        ...effective.references.sources,
        runtime: { providers: runtime?.providers ?? {}, models: [...(runtime?.models ?? []), ...sessionModels] },
      });
    assertExecutableReferences(references);
    const effectiveWithSession = references === effective.references ? effective : { ...effective, references };
    const identity = providerIdentityFor(effectiveWithSession, registry.require(modelRef).provider);
    const auditPath = resolvePath(this.#cwd, config.paths.audit);
    const ledgerPath = resolvePath(this.#cwd, config.paths.ledger);
    const cachedImageStore = this.#imageStoreInstance;
    const imageStore = cachedImageStore?.ttlDays === config.attachments.artifactTtlDays
      && cachedImageStore.maxBytes === config.attachments.artifactMaxBytes
      ? cachedImageStore.store
      : undefined;
    const snapshot: TurnSnapshot = {
      effective: effectiveWithSession,
      registry,
      audit: new Auditor(auditPath),
      ledger: new Ledger(ledgerPath, { warnedNoPrice: this.#warnedNoPrice }),
      // PL-3: one fresh credential guard per turn; captures die with the turn.
      credentialGuard: new TurnCredentialGuard(),
      modelRef,
      config,
      auditPath,
      ledgerPath,
      imageStore,
    };
    this.#config = config;
    this.#registry = registry;
    this.#auditPath = auditPath;
    this.#ledger = snapshot.ledger;
    this.#providerSource = identity.providerSource;
    this.#providerSelection = identity.providerSelection;
    return snapshot;
  }

  /**
   * Task 10 (#805, spec §3/§5): opens the parent epoch on the process runtime
   * and wires the one parent driver: settled child outcomes are enqueued from
   * `deliver`, user turns go through `submit`, synthetic wakes through
   * `submitSynthetic`, and wake audits are hash-only (I-03).
   */
  #openSubagentEpoch(): void {
    const runtime = this.#subagents;
    if (runtime === undefined) {
      this.#subagentEpoch = undefined;
      return;
    }
    let epoch: SubagentEpoch | undefined;
    const handle = runtime.openParent({
      parentSessionID: this.id,
      deliver: (outcome) => {
        if (epoch === undefined) return;
        const { sessionID, generation } = outcome;
        if (typeof sessionID !== "string" || typeof generation !== "number") return;
        const record = epoch.handle.inbox.get(sessionID, generation);
        if (record !== undefined) epoch.driver.enqueue(record);
      },
    });
    epoch = {
      handle,
      driver: createParentDriver<SubmitTurnOptions>({
        inbox: handle.inbox,
        submitUser: async (prompt, options) => {
          try {
            const result = await this.send(prompt, options?.signal, undefined, undefined, options?.turn);
            options?.capture?.(result);
          } catch (error) {
            // The driver closes the failure (delivery contract, delivery.ts); the
            // session boundary restores the original, already-sanitized error so
            // the UI keeps the pre-#805 behavior (e.g. permission.pending, #262).
            options?.onError?.(error);
            throw error;
          }
        },
        submitSynthetic: async (prompt) => {
          const result = await this.send(prompt);
          for (const listener of [...this.#wakeListeners]) {
            try {
              listener(result);
            } catch {
              // Observers never break a wake turn.
            }
          }
        },
        audit: (event) => this.#append("subagent.wake", { ...event }),
      }),
    };
    this.#subagentEpoch = epoch;
  }

  /**
   * Task 9 (#773, spec §5): closes the current parent epoch (idempotent at the
   * runtime via its memoized close promise) and opens a fresh one under the
   * same session ID — epoch restart without reconstructing the session.
   */
  async #restartSubagentEpoch(): Promise<void> {
    const runtime = this.#subagents;
    if (runtime === undefined) return;
    const previous = this.#subagentEpoch;
    this.#subagentEpoch = undefined;
    if (previous !== undefined) {
      try {
        await previous.handle.close();
      } catch {
        // Best-effort: the runtime itself audits `close_timeout`.
      }
    }
    try {
      this.#openSubagentEpoch();
    } catch {
      this.#subagentEpoch = undefined;
    }
  }

  /** Serializes the epoch restart; every clear/resume closes the previous epoch. */
  #withEpochRestart<T>(body: () => T): Promise<T> {
    const next = this.#subagentLifecycle.then(() => this.#restartSubagentEpoch());
    this.#subagentLifecycle = next.then(() => undefined, () => undefined);
    return next.then(body);
  }

  /** Auditor novo por evento: outro Auditor (runTask) avança o seq no mesmo arquivo. */
  #append(tipo: string, payload: Record<string, unknown>, auditPath: string = this.#auditPath): void {
    new Auditor(auditPath).append({ run: this.id, agent: "default", tipo, payload });
  }

  /** Dispara os hooks do turno na ordem do store; observador nunca aborta o turno. */
  #emitTurnHooks(messages: readonly ChatMessage[]): void {
    if (this.#onMessage === undefined && this.#onToolResult === undefined) return;
    const names = new Map<string, string>();
    for (const message of messages) {
      for (const call of message.toolCalls ?? []) names.set(call.id, call.name);
    }
    // `appended` já começa no prompt do turno; no fallback com `report.messages`
    // o histórico anterior vem antes, então corta no último `user` (#367).
    const start = messages.findLastIndex((message) => message.role === "user");
    if (start < 0) return;
    for (const message of messages.slice(start)) {
      if (message.role === "tool") {
        const id = message.toolCallId ?? "";
        emitHook(this.#onToolResult, {
          sessionId: this.id,
          toolCallId: sanitizeHookText(id),
          name: sanitizeHookText(names.get(id) ?? "unknown"),
          result: boundHookToolResult(message.content),
          at: new Date().toISOString(),
        });
        continue;
      }
      if (message.role === "user" || message.role === "assistant") {
        emitHook(this.#onMessage, {
          sessionId: this.id,
          message: sanitizeHookMessage(message),
          at: new Date().toISOString(),
        });
      }
    }
  }

  /** Lazily opens the image store and refreshes it only when its captured settings change. */
  #imageStore(keepRefs?: readonly string[], config: AstroConfig = this.#config): ArtifactStore {
    const ttlDays = config.attachments.artifactTtlDays;
    const maxBytes = config.attachments.artifactMaxBytes;
    const cached = this.#imageStoreInstance;
    if (cached?.ttlDays === ttlDays && cached.maxBytes === maxBytes) return cached.store;
    const store = new ArtifactStore(this.#artifactRoot, { cwd: this.#cwd, astroHome: resolveAstroHome(this.#env),
      ttlDays, maxBytes,
      ...(this.#artifactCheckPrivate === undefined ? {} : { checkPrivate: this.#artifactCheckPrivate }),
      ...(this.#artifactHardenPrivate === undefined ? {} : { hardenPrivate: this.#artifactHardenPrivate }) });
    this.#imageStoreInstance = { store, ttlDays, maxBytes };
    // Run GC once when opening a store; never remove refs from the current turn/session (ADR-0026).
    store.gc(keepRefs ?? imageRefs(this.#messages));
    return store;
  }

  get messages(): readonly ChatMessage[] {
    return this.#messages.map((message) => ({ ...message }));
  }

  get model(): string {
    return this.#modelRef;
  }

  /**
   * Modo de permissão ativo da sessão. Inicializado como o run (app.ts lê só
   * `process.env.ASTRO_PERMISSION_MODE`, nunca o `env` injetado): process.env >
   * config > ask (D-24). A TUI mostra no footer/banner (#270); `setPermissionMode`
   * troca em runtime e o próximo `send` usa o modo novo (#271) — o indicador e o
   * run nunca divergem.
   */
  permissionMode(): PermissionMode {
    return this.#permissionMode;
  }

  /**
   * Troca o modo de permissão em runtime (`/mode`, #271): valida, audita
   * `mode.changed` (só quando muda) e o próximo `send` passa o modo ao run.
   */
  setPermissionMode(mode: PermissionMode): PermissionMode {
    if (!isPermissionMode(mode)) {
      throw new Error(`invalid mode: ${String(mode)} (use bypass, allow-edits or ask)`);
    }
    if (this.#closed || this.#fatal) throw new Error("chat session closed");
    if (mode !== this.#permissionMode) {
      const previous = this.#permissionMode;
      this.#permissionMode = mode;
      this.#append("mode.changed", { previous, mode });
    }
    return this.#permissionMode;
  }

  /** Resumo da config carregada para `/config` (#273); o modo é o ativo da sessão. */
  configSummary(): ConfigSummary {
    return configSummaryOf(this.#config, this.#configPath, this.#permissionMode);
  }

  /** Teto de memória injetada (`/memory`, #532); default quando a config omite. */
  memoryMaxChars(): number {
    return this.#config.memory?.maxChars ?? DEFAULT_MEMORY_MAX_CHARS;
  }

  /** `attachments.directory.showHidden` da config efetiva, lido por `/attach <dir>` (#392). */
  attachmentsShowHidden(): boolean {
    return this.#config.attachments.directory.showHidden;
  }

  /** Ledger e audit canônicos: estado do harness que nunca entra como anexo (I-11, #392). */
  attachmentProtectedPaths(): readonly string[] {
    return [
      canonicalize(resolvePath(this.#cwd, this.#config.paths.ledger)),
      canonicalize(resolvePath(this.#cwd, this.#config.paths.audit)),
    ];
  }

  /**
   * Troca `permissions.mode` pela tela `/config` (#273): persiste no arquivo
   * primeiro (atômico e validado); se a escrita falhar, o runtime não muda.
   * Depois atualiza a config em memória e aplica via `setPermissionMode`
   * (audita `mode.changed`; o próximo `send` usa o modo novo).
   */
  savePermissionMode(mode: PermissionMode): PermissionMode {
    if (!isPermissionMode(mode)) {
      throw new Error(`invalid mode: ${String(mode)} (use bypass, allow-edits or ask)`);
    }
    if (this.#closed || this.#fatal) throw new Error("chat session closed");
    // #494: a write in the project cannot widen the global ceiling; on failure, nothing is
    // written and the session stays in the previous mode. The home is resolved with the same
    // loader merge (`process.env` + session env): a partial env does not relocate ~/.astro.
    const env = { ...process.env, ...this.#env };
    if (env.ASTRO_NO_GLOBAL_CONFIG !== "1") {
      const permissions = loadGlobalConfig(env)?.permissions;
      assertModeWithinGlobal(isPlainObject(permissions) ? permissions.mode : undefined, mode);
    }
    updateConfigPermissionsMode(this.#configPath, mode);
    this.#config = { ...this.#config, permissions: { mode } };
    return this.setPermissionMode(mode);
  }

  /**
   * Aplica edições do `/config` (#558): grava no arquivo primeiro (pré-validado
   * contra a camada global, ADR-0029, e atômico); se falhar, runtime e arquivo
   * ficam intactos. Depois recarrega a config do disco e, se
   * `permissions.mode` mudou, reaplica na sessão (audita `mode.changed`). O
   * próximo `send` chama `runTask` com o mesmo `configPath`, que relê o
   * arquivo — o valor novo vale já no próximo turno.
   */
  applyConfigEdits(edits: Partial<Record<EditableConfigKey, string>>): AstroConfig {
    if (this.#closed || this.#fatal) throw new Error("chat session closed");
    // Same loader merge: a partial env does not relocate ~/.astro (#494).
    const env = { ...process.env, ...this.#env };
    updateConfigKnobs(this.#configPath, edits, { env });
    this.reload();
    const mode = resolvePermissionMode(process.env.ASTRO_PERMISSION_MODE, this.#config.permissions.mode);
    if (mode !== this.#permissionMode) this.setPermissionMode(mode);
    return this.#config;
  }

  /**
   * Revoga uma pasta confiável (#267): remove do store global (`$ASTRO_HOME`) e
   * audita `trust.revoked`; `false` quando a pasta não estava na lista (no-op).
   * O próximo open do cwd revogado volta a perguntar no TTY.
   */
  revokeTrustedFolder(dir: string): boolean {
    if (this.#closed || this.#fatal) throw new Error("chat session closed");
    const folders = new TrustedFolders(trustStatePath(this.#env));
    const removed = folders.revoke(dir);
    if (removed) this.#append("trust.revoked", { folder: canonicalFolder(dir) });
    return removed;
  }

  /** Pastas confiáveis no mesmo store (`$ASTRO_HOME` da sessão) usado pela revogação (#267). */
  trustedFolders(): string[] {
    return new TrustedFolders(trustStatePath(this.#env)).list();
  }

  /** Status do budget para `/usage` (#63): `undefined` sem budget na config; senão deriva do ledger. */
  budgetStatus(): BudgetStatus | undefined {
    return this.#config.budget === undefined ? undefined : budgetStatus(this.#config.budget, this.#ledger);
  }

  /** Status da quota do domínio ativo (#64, F6-3); `undefined` sem limite declarado. */
  quotaStatus(): QuotaStatus | undefined {
    const provider = this.#registry.require(this.#modelRef).provider;
    const quotaDomain = this.#config.providers[provider]?.quotaDomain ?? "default";
    return quotaStatus(this.#ledger, quotasForPreset(this.#config) ?? {}, quotaDomain);
  }

  /**
   * Provider-scoped usage for `/usage` (#1001): `undefined` unless the active
   * provider is codex-oauth. Fail-soft: any credential or network failure
   * becomes `usage: undefined` (rendered `n/a`), never an error.
   */
  async usageLimits(): Promise<ProviderUsage | undefined> {
    const modelEntry = this.#registry.require(this.#modelRef);
    const providerConfig = this.#config.providers[modelEntry.provider];
    if (providerConfig?.kind !== "codex-oauth") return undefined;
    try {
      const setup = createProvider(this.#config, modelEntry, this.#env ?? process.env);
      const usage = setup.provider instanceof CodexOAuthProvider ? await setup.provider.usage() : undefined;
      return { provider: "codex-oauth", usage };
    } catch {
      return { provider: "codex-oauth", usage: undefined };
    }
  }

  get providerSource(): ProviderSource {
    return this.#providerSource;
  }

  get providerSelection(): ProviderSelection {
    return this.#providerSelection;
  }

  /** Avisos do load efetivo (ex.: config ausente). */
  get warnings(): readonly string[] {
    return this.#warnings;
  }

  /** PL-5 (#668): a guarded removal commit only runs between turns. */
  isTurnActive(): boolean {
    return this.#busy;
  }

  /**
   * PL-5 (#668): preflight input + guarded commit context for `/provider remove`.
   * Sources, ledger and audit come from the session's own files; the target lock
   * is the global store lock, fail-closed. `mutate` is supplied by the caller.
   * The project layer is read from the raw config file: a layer this session knows
   * and that is gone now is unreadable, so the removal fails closed (#974).
   */
  removalSupport(target: string, mutate: () => void): RemovalSupport {
    const env = this.#env ?? process.env;
    return {
      input: {
        kind: "provider",
        target,
        configPath: this.#configPath,
        env,
        run: this.id,
        vault: new Vault(vaultPath(env)),
        allowMissingProject: () => this.#projectLayer.allowMissing(),
      },
      context: {
        run: this.id,
        auditor: new Auditor(this.#auditPath),
        isTurnActive: () => this.#busy,
        accountLocks: () => activeLocks(this.#ledger).map((lock) => ({ accountRef: lock.accountRef })),
        readSources: () => readReferenceSources({ configPath: this.#configPath, env, allowMissing: this.#projectLayer.allowMissing() }),
        withTargetLock: (critical) => withFileLock(`${globalConfigPath(env)}.lock`, critical),
        mutate,
      },
    };
  }

  /** Recarrega config/perfis do disco; com followActive adota o provider ativo. */
  reload(followActive = false): void {
    const followDefault = !this.#modelExplicit && this.#modelRef === this.#config.agent.model;
    const effective = loadEffectiveConfig(this.#configPath, {
      ...(this.#env === undefined ? {} : { env: this.#env }),
      ...(this.#providerFlag === undefined ? {} : { provider: this.#providerFlag }),
      selectedModel: this.#modelRef,
      allowMissing: this.#allowMissing,
      deferReferenceErrors: true,
    });
    this.#config = effective.config;
    this.#registry = new Registry(this.#config);
    this.#discovered.clear();
    for (const [ref, source] of this.#modelSources) {
      if (source === "discovered") this.#modelSources.delete(ref);
    }
    this.#hydrateCatalogModels();
    if (followDefault) this.#modelRef = effective.config.agent.model;
    // Preserve an explicit selection; the next turn's frozen preflight rejects it if it vanished.
    const selected = this.#registry.get(this.#modelRef);
    const identity = providerIdentityFor(effective, selected?.provider ?? effective.activeProvider);
    this.#providerSource = identity.providerSource;
    this.#providerSelection = identity.providerSelection;
  }

  /** Nome `provider/id` do modelo atual. */
  modelName(): string {
    const model = this.#registry.require(this.#modelRef);
    return `${model.provider}/${model.id}`;
  }

  listModels(): string[] {
    return this.#registry.list().map((model) => `${model.provider}/${model.id}`);
  }

  /** Curated entry eligible for this provider; kind/baseUrl must match the seed. */
  #catalogEntryFor(provider: string, config = this.#config): CatalogEntry | undefined {
    const entry = catalogEntry(provider);
    const providerConfig = config.providers[provider];
    if (entry === undefined || providerConfig === undefined || entry.kind !== providerConfig.kind) return undefined;
    if (entry.baseUrl !== undefined && providerConfig.baseUrl !== undefined && entry.baseUrl !== providerConfig.baseUrl) return undefined;
    return entry;
  }

  /** Adds the curated cards of configured providers as session-only models. */
  #hydrateCatalogModels(target: Registry = this.#registry, config = this.#config): void {
    // A model that becomes a config entry on reload must stop reporting the old source.
    for (const [ref, source] of this.#modelSources) {
      if (source === "catalog") this.#modelSources.delete(ref);
    }
    for (const provider of Object.keys(config.providers)) {
      const entry = this.#catalogEntryFor(provider, config);
      if (entry === undefined) continue;
      for (const card of entry.cards) {
        if (card.status !== "active") continue;
        const ref = `${provider}/${card.id}`;
        // D-10: a pricing override wins over the card price, as in the Registry constructor.
        const price = config.pricing?.[ref] ?? card.price ?? undefined;
        const added = target.addModel({
          provider,
          id: card.id,
          tags: [...card.tags],
          context: card.context,
          status: card.status,
          capabilities: { tools: card.tools },
          ...(price === undefined ? {} : { price }),
        });
        if (added) this.#modelSources.set(ref, "catalog");
      }
    }
  }

  /** Re-adds the last discovered ids to a registry (turn snapshot or fresh refresh). */
  #hydrateDiscoveredModels(target: Registry = this.#registry, config = this.#config): string[] {
    const added: string[] = [];
    for (const [provider, models] of this.#discovered) {
      // A provider removed on disk must not keep its ids selectable until reload.
      if (config.providers[provider] === undefined) continue;
      const entry = this.#catalogEntryFor(provider, config);
      for (const model of models) {
        const ref = `${provider}/${model.id}`;
        if (target.get(ref) !== undefined) continue;
        const card = entry?.cards.find((item) => item.id === model.id);
        // The catalog owns the lifecycle: never revive a retired card as an active id.
        if (card !== undefined && card.status !== "active") continue;
        const context = model.context !== undefined && Number.isInteger(model.context) && model.context > 0
          ? model.context
          : 8192;
        // Discovered facts stay conservative (#921): no card tags/price, price only from D-10.
        const price = config.pricing?.[ref];
        const created = target.addModel({
          provider,
          id: model.id,
          tags: [],
          context,
          status: "active",
          capabilities: { tools: false },
          ...(price === undefined ? {} : { price: { ...price } }),
        });
        if (created) {
          this.#modelSources.set(ref, "discovered");
          added.push(ref);
        }
      }
    }
    return added;
  }

  #apiKeyFor(provider: string): string | undefined {
    const env = this.#env ?? process.env;
    const config = this.#config.providers[provider];
    if (config === undefined || !("credentialRef" in config)) return undefined;
    const ref = config.credentialRef;
    if (typeof ref !== "string" || ref.length === 0) return undefined;
    try {
      return resolveCredentialValue(ref, env, new Vault(vaultPath(env)));
    } catch {
      return undefined;
    }
  }

  /** Rebuilds the registry with catalog + provider lists; typed failures, one run per call (#921). */
  async refreshModels(): Promise<RefreshModelsResult> {
    if (this.#refreshInFlight !== undefined) return this.#refreshInFlight;
    if (this.#busy) return { added: 0, errors: [], skipped: "turn_in_progress" };
    const run = this.#runRefresh();
    this.#refreshInFlight = run;
    try {
      return await run;
    } finally {
      this.#refreshInFlight = undefined;
    }
  }

  async #runRefresh(): Promise<RefreshModelsResult> {
    if (this.#closed || this.#fatal) return { added: 0, errors: [] };
    this.#refreshing = true;
    try {
      const previous = new Map(this.#discovered);
      // `added` is a delta: ids already discovered before this run do not count.
      const previousRefs = new Set([...previous].flatMap(([provider, models]) => models.map((model) => `${provider}/${model.id}`)));
      this.#registry = new Registry(this.#config);
      this.#modelSources.clear();
      this.#hydrateCatalogModels();
      const next = new Map<string, readonly DiscoveredModel[]>();
      const errors: Array<{ provider: string; error: DiscoveryError }> = [];
      for (const [provider, config] of Object.entries(this.#config.providers)) {
        // `close()` does not wait for a refresh: stop before mutating a closed session.
        if (this.#closed || this.#fatal) return { added: 0, errors: [] };
        const kept = previous.get(provider);
        try {
          const apiKey = this.#apiKeyFor(provider);
          const result = await discoverProviderModels(provider, config, {
            ...(this.#fetchLike === undefined ? {} : { fetchFn: this.#fetchLike }),
            ...(apiKey === undefined ? {} : { apiKey }),
          });
          if (result.error !== undefined) {
            errors.push({ provider, error: result.error });
            if (kept !== undefined) next.set(provider, kept);
            continue;
          }
          next.set(provider, result.models);
        } catch {
          // A malformed header or adapter bug must not escape the typed contract.
          errors.push({ provider, error: "discovery_invalid" });
          if (kept !== undefined) next.set(provider, kept);
        }
      }
      if (this.#closed || this.#fatal) return { added: 0, errors: [] };
      this.#discovered.clear();
      for (const [provider, models] of next) this.#discovered.set(provider, models);
      const added = this.#hydrateDiscoveredModels().filter((ref) => !previousRefs.has(ref)).length;
      return { added, errors };
    } finally {
      this.#refreshing = false;
    }
  }

  /** One list for the picker: config + eligible catalog + discovered, with provenance. */
  listAvailableModels(): AvailableModel[] {
    const catalogProviders = Object.keys(this.#config.providers)
      .filter((provider) => this.#catalogEntryFor(provider) !== undefined);
    const catalog = catalogProviders.flatMap((provider) => {
      const entry = this.#catalogEntryFor(provider);
      return entry === undefined ? [] : [entry];
    });
    const config = this.#config.models
      .filter((model) => (model.status ?? "active") === "active")
      .map((model) => {
        const ref = `${model.provider}/${model.id}`;
        const price = this.#config.pricing?.[ref] ?? model.price;
        return {
          ref,
          provider: model.provider,
          id: model.id,
          tags: [...model.tags],
          context: model.context,
          status: model.status ?? "active",
          ...(price === undefined ? {} : { price }),
        };
      });
    return mergeAvailableModels({
      config,
      catalog,
      catalogProviders,
      ...(this.#config.pricing === undefined ? {} : { pricing: this.#config.pricing }),
      discovered: [...this.#discovered]
        .filter(([provider]) => this.#config.providers[provider] !== undefined)
        .map(([provider, models]) => ({ provider, models })),
    });
  }

  /** Active models with metadata for the TUI selector; `source` names provenance. */
  listModelInfo(): ModelInfo[] {
    return this.#registry.list().map((model) => {
      const ref = `${model.provider}/${model.id}`;
      return {
        ref,
        provider: model.provider,
        id: model.id,
        tags: model.tags,
        context: model.context,
        status: model.status,
        ...(model.price === undefined ? {} : { price: model.price }),
        source: this.#modelSources.get(ref) ?? "config",
      };
    });
  }

  listProviders(): ProviderInfo[] {
    return Object.entries(this.#config.providers).map(([name, provider]) => ({
      name,
      kind: provider.kind,
      ...("credentialRef" in provider && typeof provider.credentialRef === "string"
        ? { credentialRef: provider.credentialRef }
        : {}),
      quotaDomain: provider.quotaDomain ?? "default",
      models: this.#config.models
        .filter((model) => model.provider === name && this.#registry.get(`${name}/${model.id}`)?.status === "active")
        .map((model) => model.id),
    }));
  }

  providerName(): string {
    return this.#registry.require(this.#modelRef).provider;
  }

  /** Health agregado (F6-6) para a status bar da TUI; sob demanda. */
  health(): Promise<HealthReport> {
    return runHealthCheck(this.#config, this.#env ?? process.env);
  }

  /** Teste real mínimo de um provider (C6); sob demanda na tela de providers. */
  probeProvider(name: string): Promise<HealthCheck> {
    return probeProvider(this.#config, name, this.#env ?? process.env);
  }

  /** Login device flow do Codex; grava no vault só depois do exchange (ADR-0043). */
  async loginCodex(name: string, signal?: AbortSignal): Promise<CodexLoginStart> {
    const provider = this.#config.providers[name];
    if (provider === undefined || provider.kind !== "codex-oauth") {
      throw new Error(`provider "${name}" is not codex-oauth`);
    }
    const credentialsPath = (provider as { credentialsPath?: string }).credentialsPath ?? "~/.codex/auth.json";
    const expanded = expandHomePath(credentialsPath);
    if (!isAbsolute(expanded)) throw new Error(`credentialsPath "${credentialsPath}" must be absolute or start with ~`);
    const path = resolve(expanded);
    const canonical = (value: string): string => {
      try { return realpathSync(value); } catch {
        try { return join(realpathSync(dirname(value)), basename(value)); } catch { return resolve(value); }
      }
    };
    const root = findGitRoot(this.#cwd);
    if (root !== undefined) {
      const relRoot = relative(canonical(root), canonical(path));
      const insideRepo = relRoot === "" || (relRoot !== ".." && !relRoot.startsWith(`..${sep}`) && !isAbsolute(relRoot));
      if (insideRepo) throw new Error("credentialsPath cannot be inside the repository");
    }
    // The path may not exist: a vault-only install has no Codex CLI file, and the
    // login writes the vault. A path that exists must be a usable file, checked by
    // the same rule the run preflight applies (#1006).
    assertCodexCredentialsPath(path, credentialsPath);
    const start = await startCodexLogin({
      ...(signal === undefined ? {} : { signal }),
      ...(this.#fetchLike === undefined ? {} : { fetchLike: this.#fetchLike }),
    });
    const vault = new Vault(vaultPath(this.#env ?? process.env));
    return {
      ...start,
      done: start.done.then((tokens) => {
        throwIfAborted(signal);
        saveCodexVault(vault, tokens);
        return tokens;
      }),
    };
  }

  /** Troca de provider mantendo o id do modelo quando existir; senão o primeiro ativo. */
  setProvider(name: string): string {
    if (!(name in this.#config.providers)) throw new Error(`provider "${name}" is not configured`);
    const candidates = this.#config.models
      .filter((model) => model.provider === name)
      .map((model) => this.#registry.get(`${name}/${model.id}`))
      .filter((model): model is ModelEntry => model !== undefined && model.status === "active");
    if (candidates.length === 0) throw new Error(`provider "${name}" has no active model`);
    const currentId = this.#registry.require(this.#modelRef).id;
    const chosen = candidates.find((model) => model.id === currentId) ?? candidates[0]!;
    this.#modelRef = `${name}/${chosen.id}`;
    this.#modelExplicit = true;
    return this.#modelRef;
  }

  /** Troca o modelo do próximo turno (sem reiniciar); valida contra o registry. */
  setModel(ref: string): string {
    const model = this.#registry.require(ref);
    this.#modelRef = `${model.provider}/${model.id}`;
    this.#modelExplicit = true;
    return this.#modelRef;
  }

  /**
   * Limpa o histórico preservando o system; acumulados da sessão continuam.
   * Task 9 (#773, spec §5): async and idempotent — closes the old parent
   * subagent epoch (cancelling children, invalidating pending deliveries)
   * and restarts it, without reconstructing the session.
   */
  async clear(): Promise<void> {
    if (this.#busy || this.#refreshing) throw new Error("turn already in progress");
    await this.#withEpochRestart(() => {
      this.#messages = [{ role: "system", content: this.#systemPrompt }];
      this.#resumedFrom = undefined;
      this.#lineage = [];
    });
  }

  /** Compacta o histórico: pede ao provider um sumário sem tools, substitui mensagens (mantém system). */
  async compact(force = false): Promise<string> {
    if (this.#busy || this.#refreshing) throw new Error("turn already in progress");
    if (this.#closed || this.#fatal) throw new Error("chat session closed");

    // If there is no history beyond the system, it is a no-op
    if (this.#messages.length <= 1) return "empty history, nothing to compact";

    const modelEntry = this.#registry.require(this.#modelRef);
    const setup = createProvider(this.#config, modelEntry, this.#env ?? process.env);
    const provider = setup.provider;
    // Mesma quota do caminho normal: o resumo é uma chamada paga.
    assertWithinQuota(this.#ledger, quotasForPreset(this.#config) ?? {}, setup.quotaDomain);
    // CMP-6: `/compact force` ignora a pausa do breaker e zera o contador,
    // depois da checagem de quota (o reset é auditado mesmo se o resumo falhar).
    if (force) {
      forceCompaction(this.#ledger, this.id, "default");
      this.#append("compaction.manual", { forced: true, phase: "reset" });
    }

    // Prepara mensagens para sumarização: remove o system, mas preserva os pares
    // tool call/result (o provider rejeita tool sem o assistant que a pediu).
    const history = this.#messages
      .filter((m) => m.role !== "system")
      .map((m) => ({
        role: m.role,
        content: m.content,
        ...(m.toolCallId === undefined ? {} : { toolCallId: m.toolCallId }),
        ...(m.toolCalls === undefined ? {} : { toolCalls: m.toolCalls }),
      }) as ChatMessage);

    const summaryPrompt = "Summarize the conversation below concisely, preserving facts, decisions and pending tasks. Do not include greetings or meta-commentary.";
    const request: ChatMessage[] = [
      { role: "system", content: summaryPrompt },
      ...history,
    ];

    // Chama provider SEM tools; o prompt passa pela mesma redação do send (I-03).
    const response = await provider.complete({
      model: this.#modelRef,
      messages: safePrompt(request),
      tools: undefined,
    });

    this.#ledger.record({
      run: this.id,
      agent: "default",
      provider: response.provider ?? modelEntry.provider,
      model: response.model ?? modelEntry.id,
      ...(setup.credentialRef === undefined ? {} : { credentialRef: setup.credentialRef }),
      quotaDomain: setup.quotaDomain,
      tokensIn: response.usage.inputTokens,
      tokensOut: response.usage.outputTokens,
    }, modelEntry.price);
    this.#append("compaction.manual", {
      tokensIn: response.usage.inputTokens,
      tokensOut: response.usage.outputTokens,
      forced: force,
    });

    const summary = response.content.trim();

    // O sumário mantém só o metadado dos anexos (inclusive o sumário anterior);
    // os bytes continuam fora do store e o export conserva os refs.
    const preservedAttachments = new Map<string, AttachmentMeta>();
    for (const message of this.#messages) {
      for (const attachment of message.attachments ?? []) {
        const key = attachment.ref ?? `${attachment.kind}:${attachment.name}:${attachment.sizeBytes}:${attachment.mediaType}`;
        preservedAttachments.set(key, attachment);
      }
    }

    // Substitui histórico pelo system + sumário
    this.#messages = [
      { role: "system", content: this.#systemPrompt },
      { role: "assistant", content: summary,
        ...(preservedAttachments.size === 0 ? {} : { attachments: [...preservedAttachments.values()] }) },
    ];

    // Atualiza contadores da sessão
    this.#tokensIn += response.usage.inputTokens;
    this.#tokensOut += response.usage.outputTokens;
    if (response.usage.inputTokens > 0 || response.usage.outputTokens > 0) {
      this.#costKnown = false; // preço exato depende do modelo; ledger já tem o detalhe
    }
    // CMP-6: uma compactação manual bem-sucedida zera o contador do breaker.
    recordCompactionSuccess(this.#ledger, this.id, "default");

    // Auditoria sem conteúdo do prompt
    this.#append("chat.compact", {
      tokensIn: response.usage.inputTokens,
      tokensOut: response.usage.outputTokens,
      model: this.modelName(),
    });

    return summary;
  }

  /** Reidrata imagens do artifact store validando hash e linhagem; falha não altera a sessão. */
  #rehydrate(messages: readonly ChatMessage[], lineage: readonly string[]): ChatMessage[] {
    const refs = imageRefs(messages);
    if (refs.length === 0) return messages.map(withoutImages);
    const store = this.#imageStore(refs);
    return messages.map((message) => {
      const clean = withoutImages(message);
      // Só mensagem de usuário carrega imagem no wire; o metadado do sumário
      // (assistant) é retido intencionalmente mesmo se o artefato expirou: não
      // vira image_url nem reidrata, e o export preserva o resumo (#252).
      if (message.role !== "user") return clean;
      const images: ImagePart[] = [];
      const kept: AttachmentMeta[] = [];
      for (const attachment of message.attachments ?? []) {
        if (attachment.kind !== "image" || attachment.ref === undefined) {
          kept.push(attachment);
          continue;
        }
        try {
          const meta = store.meta(attachment.ref);
          const allowed = meta.sessionId !== undefined && lineage.includes(meta.sessionId);
          if (!allowed) {
            throw new AttachmentError("attachment_image_invalid", `image from another session: ${attachment.ref}`);
          }
          const bytes = store.read(attachment.ref);
          images.push({ mediaType: meta.mediaType, dataBase64: Buffer.from(bytes).toString("base64") });
          kept.push(attachment);
        } catch (error) {
          // An old snapshot with a redacted ref or a missing artifact/sidecar cannot
          // bring down resume: drop the image and the metadata, warn and
          // keep the session resumable (#252). Integrity/lineage are fatal.
          const unavailable = error instanceof AttachmentError
            && (error.code === "attachment_artifact_missing"
              || (error.code === "attachment_image_invalid" && attachment.ref.includes("[REDACTED]")));
          if (unavailable) {
            console.warn("warning: unavailable image ignored while resuming the session");
            continue;
          }
          throw error;
        }
      }
      const { attachments: _attachments, ...withoutAttachments } = clean;
      const base = kept.length === 0 ? withoutAttachments : { ...clean, attachments: kept };
      return images.length === 0 ? base : { ...base, images };
    });
  }

  /**
   * Retoma uma sessão gravada: troca o system, mantém mensagens e acumulados.
   * Task 9 (#773, spec §5): async and idempotent — closes/restarts the parent
   * subagent epoch (session replacement; existing child snapshots never migrate)
   * and filters every `subagent` call/result in the loaded history to
   * ID/generation/promptHash/delivery metadata before it enters the session.
   */
  async resume(snapshot: SessionSnapshot): Promise<void> {
    if (this.#busy || this.#refreshing) throw new Error("turn already in progress");
    if (this.#closed || this.#fatal) throw new Error("chat session closed");
    await this.#withEpochRestart(() => {
      const lineage = [...new Set([...(snapshot.lineage ?? []), snapshot.id])].slice(-32);
      const messages = this.#rehydrate(
        filterSubagentMessages(snapshot.messages.filter((message) => message.role !== "system")),
        lineage,
      );
      this.#lineage = lineage;
      this.#messages = [
        { role: "system", content: this.#systemPrompt },
        ...messages,
      ];
      // #986: the resumed run's model is an explicit choice — the profile chain
      // must not reroute it, whether or not the model is still active.
      this.#modelExplicit = true;
      if (this.#registry.get(snapshot.model)?.status === "active") {
        this.#modelRef = snapshot.model;
      }
      this.#turns = snapshot.turns;
      this.#steps = snapshot.rounds ?? 0;
      this.#tokensIn = snapshot.tokensIn;
      this.#tokensOut = snapshot.tokensOut;
      this.#costKnown = snapshot.costUsd !== null;
      this.#costUsd = snapshot.costUsd ?? 0;
      this.#resumedFrom = { id: snapshot.id, startedAt: snapshot.startedAt };
      this.#append("session.resumed", { turns: snapshot.turns, model: this.#modelRef });
    });
  }

  /** 4º parâmetro (`attachments`) é transitório: a TUI migra para `SendTurnOptions` no próximo PR. Com o 5º, ele é a fonte de verdade (dedupe, teto, aprovação, store e metas). */
  async send(
    prompt: string,
    signal?: AbortSignal,
    onToken?: (text: string) => void,
    attachments?: AttachmentMeta[],
    turn?: SendTurnOptions,
  ): Promise<TurnResult> {
    if (this.#closed || this.#fatal) throw new Error("chat session closed");
    if (this.#busy || this.#refreshing) throw new Error("turn already in progress");
    const snapshot = this.#captureTurn();
    const contextLimit = snapshot.registry.require(snapshot.modelRef).context;
    const permissionMode = this.#permissionMode;
    // #594: the turn is the session limit; the first turn beyond `run.maxTurns` is
    // refused before any provider call, with the setting named so the user can
    // raise it. #859: the refusal is audited, otherwise `run.completed` would claim
    // a clean run after a turn the user asked for and never got.
    const maxTurns = snapshot.config.run?.maxTurns ?? 500;
    if (maxTurns !== "unlimited" && this.#turns >= maxTurns) {
      this.#failedTurns += 1;
      this.#append("turn.failed", { error: "MaxTurnsError" });
      throw new MaxTurnsError(maxTurns, this.#turns);
    }
    this.#busy = true;
    // #859: the session owns the turn signal so `close()` can abort a turn the TUI
    // does not track (an automatic wake turn never sets the TUI's busyRef).
    const turnAbort = new AbortController();
    this.#turnAbort = turnAbort;
    const turnSignal = signal === undefined ? turnAbort.signal : AbortSignal.any([signal, turnAbort.signal]);
    try {
      const turnId = randomUUID();
      const before = this.#messages;
      const baseline = snapshot.ledger.readAll().length;
      let metas = attachments;
      let images: ImagePart[] | undefined;
      let turnImageStore = snapshot.imageStore;
      if (turn?.attachments !== undefined) {
        const prepared = await prepareTurnAttachments({ attachments: turn.attachments, owner: { sessionId: this.id, runId: this.id,
          ...(this.#lineage.length === 0 ? {} : { lineage: this.#lineage }) },
          ...(turn.approveAttachment === undefined ? {} : { approver: turn.approveAttachment }),
          ...(turn.attachments.some((a) => a.kind === "image") ? { store: () => {
            turnImageStore ??= this.#imageStore(undefined, snapshot.config);
            return turnImageStore;
          } } : {}),
          audit: (tipo, payload) => this.#append(tipo, payload, snapshot.auditPath) });
        metas = prepared.metas.length === 0 ? undefined : prepared.metas;
        images = prepared.images.length === 0 ? undefined : prepared.images;
      }
      // The image enters the estimate and the pre-check before any request (ADR-0026).
      const guard = guardContext([...before, { role: "user", content: prompt,
        ...(metas === undefined ? {} : { attachments: metas }),
        ...(images === undefined ? {} : { images }) }], contextLimit);
      const history = guard.messages.slice(0, -1); // the last one is this turn's prompt
      // Attachment pre-check before any request (ADR-0026/D-22): tokens of the whole
      // turn + output reserve. `originalTokens` (before trimming) prevents the
      // attachment from fitting just because the guard silently dropped history; guardContext
      // is not a backstop.
      if (metas !== undefined && metas.length > 0) {
        const window = contextLimit;
        const reserve = effectiveOutputCap(snapshot.config.outputLimit, window);
        if (guard.originalTokens + reserve > window) {
          throw new AttachmentError("attachment_turn_too_large",
            `attachments exceed the model context window: ~${guard.originalTokens} tokens + ${reserve} output > ${window}`);
        }
      }
      this.#append("chat.prompt", { taskHash: shortTaskHash(prompt) }, snapshot.auditPath);

      let report: RunReport;
      try {
        report = await runTask({
          runtime: snapshot,
          approvalConfigPath: this.#configPath,
          task: prompt,
          cwd: this.#cwd,
          ...(this.#env === undefined ? {} : { env: this.#env }),
          signal: turnSignal,
          runId: this.id,
          // #986: only an explicit model choice is forwarded. Without it,
          // runTask derives baseProfile from config.agent.profile and routes the
          // declared modelPool fallback chain, exactly like the CLI path.
          ...(this.#modelExplicit ? { model: snapshot.modelRef } : {}),
          warnedNoPrice: this.#warnedNoPrice,
          todoPlans: this.#todoPlans,
          permissionMode, // Runtime /mode changes apply to the next turn (#271).
          suppressRunEvents: true,
          ...(this.#allowMissing ? { allowMissingConfig: true } : {}),
          history,
          ...(metas === undefined ? {} : { attachments: metas }),
          ...(images === undefined ? {} : { images }),
          ...(onToken === undefined ? {} : { onToken }),
          turnId,
          ...(turn?.observer === undefined ? {} : { onTurnEvent: turn.observer }),
          ...(this.#approveSwap === undefined ? {} : { approveSwap: this.#approveSwap }),
          ...(this.#budgetDecider === undefined ? {} : { onBudgetExceeded: this.#budgetDecider }),
          ...(this.#approveTool === undefined ? {} : { approveTool: this.#approveTool }),
          ...(this.#trustAsk === undefined ? {} : { trustAsk: this.#trustAsk }),
          ...(this.#questionAsk === undefined ? {} : { questionAsk: this.#questionAsk }),
          ...(this.#allowCritical === undefined ? {} : { allowCritical: this.#allowCritical }),
          ...(this.#allowSensitive === undefined ? {} : { allowSensitive: this.#allowSensitive }),
          // Task 9/10 (#773, #805): the live parent epoch handle flows to the run,
          // so `runTask` registers the `subagent` tool behind this guard.
          ...(this.#subagentEpoch === undefined ? {} : { subagents: this.#subagentEpoch.handle }),
        });
      } catch (error) {
        // Uso gasto antes da falha fica no ledger: contabiliza no acumulado da sessão
        for (const entry of snapshot.ledger.readAll().slice(baseline)) {
          this.#tokensIn += entry.tokensIn;
          this.#tokensOut += entry.tokensOut;
          if (entry.costUsd === null) this.#costKnown = false;
          else this.#costUsd += entry.costUsd;
        }
        // #859: `runTask` no longer audits `run.stopped` for a session-owned run
        // (one terminal event per run), so the failed turn records itself here;
        // names only, never the message (I-03). A wrapped fatal error keeps its
        // identity in the cause chain (budget vs swap).
        if (!isCancellation(error, turnSignal)) {
          this.#failedTurns += 1;
          const cause = error instanceof Error && error.cause instanceof Error ? error.cause.name : undefined;
          this.#append("turn.failed", {
            error: error instanceof Error ? error.name : "UnknownError",
            ...(cause === undefined ? {} : { cause }),
            ...(isFatalSessionError(error) ? { fatal: true } : {}),
          }, snapshot.auditPath);
        }
        // Budget/swap negados encerram a sessão (checkpoint fica interrupted)
        if (isFatalSessionError(error)) this.#fatal = true;
        throw error;
      }

      const next: ChatMessage[] = [...(report.messages ?? guard.messages), { role: "assistant", content: report.final }];
      this.#messages = next.map(withoutImages);
      this.#turns++;
      this.#steps += report.steps;
      this.#tokensIn += report.tokensIn;
      this.#tokensOut += report.tokensOut;
      if (report.costUsd === null) this.#costKnown = false;
      else this.#costUsd += report.costUsd;
      const appended = report.appended ?? [...(report.messages ?? guard.messages), { role: "assistant", content: report.final }];
      this.#emitTurnHooks(appended);
      // Task 10 (#805, spec §5): a valid explicit `subagent` call in this turn
      // lets the driver pump automatic wakes.
      if (appended.some((message) => (message.toolCalls ?? []).some((call) => call.name === "subagent"))) {
        this.#subagentEpoch?.driver.noteSubagentCall();
      }

      return {
        final: report.final,
        model: report.model,
        servedModels: report.servedModels,
        steps: report.steps,
        tokensIn: report.tokensIn,
        tokensOut: report.tokensOut,
        costUsd: report.costUsd,
        totalTokensIn: this.#tokensIn,
        totalTokensOut: this.#tokensOut,
        totalCostUsd: this.#costKnown ? this.#costUsd : null,
        contextTokens: guard.tokens,
        contextLimit,
        contextRatio: guard.ratio,
        warning: guard.warning,
        trimmed: guard.trimmed,
      };
    } finally {
      this.#busy = false;
      this.#turnAbort = undefined;
      // Task 10 (#805, spec §5): pump the parent driver after every turn outcome.
      if (this.#subagentEpoch !== undefined) void this.#subagentEpoch.driver.pump();
    }
  }

  /**
   * Task 10 (#805, spec §5): submits a user turn through the one parent driver
   * so user turns and automatic wakes serialize; without a runtime it is `send`.
   */
  async submit(prompt: string, signal?: AbortSignal, turn?: SendTurnOptions): Promise<TurnResult> {
    const epoch = this.#subagentEpoch;
    if (epoch === undefined) return this.send(prompt, signal, undefined, undefined, turn);
    let captured: TurnResult | undefined;
    let failure: unknown;
    let failed = false;
    try {
      await epoch.driver.submitUser(prompt, {
        signal,
        turn,
        capture: (result) => {
          captured = result;
        },
        onError: (error) => {
          failed = true;
          failure = error;
        },
      });
    } catch (error) {
      // The driver rejects with a closed ParentDriverError; the original turn
      // error (already sanitized by the session) is what the caller saw before
      // this seam existed (#805, #262).
      if (failed) throw failure;
      throw error;
    }
    return captured as TurnResult;
  }

  /** Task 10 (#805, spec §7): subscribes to automatic wake turns (TUI/REPL rendering). */
  onWake(listener: (result: TurnResult) => void): () => void {
    this.#wakeListeners.add(listener);
    return () => {
      this.#wakeListeners.delete(listener);
    };
  }

  contextLimit(): number {
    return this.#registry.require(this.#modelRef).context;
  }

  snapshot(): SessionSnapshot {
    return {
      id: this.id,
      startedAt: this.startedAt,
      model: this.modelName(),
      // Task 9 (#773, spec §5/§6): `subagent` calls/results are filtered to
      // ID/generation/promptHash/delivery metadata before any persistence.
      messages: filterSubagentMessages(this.#messages.map(withoutImages)),
      turns: this.#turns,
      rounds: this.#steps,
      preset: this.#config.preset === "control" ? "control" : "default",
      tokensIn: this.#tokensIn,
      tokensOut: this.#tokensOut,
      costUsd: this.#costKnown ? this.#costUsd : null,
      ...(this.#resumedFrom === undefined ? {} : { resumedFrom: this.#resumedFrom }),
      ...(this.#lineage.length === 0 ? {} : { lineage: this.#lineage }),
    };
  }

  /**
   * Waits for an in-flight turn, bounded by `timeoutMs`. Private: `close()` is
   * the single public boundary for exit semantics (#859).
   */
  async #waitForTurn(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (this.#busy) {
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, TURN_CLOSE_POLL_MS));
    }
    return true;
  }

  /**
   * Task 10 (#805): async idempotent close — the memoized promise is returned on
   * every call, `send` rejects from the first call on, `run.completed` is
   * audited exactly once and the parent epoch closes before the caller closes
   * the process runtime (ordered epoch → runtime).
   *
   * #859: a turn in flight is aborted — the session owns the turn signal, so an
   * automatic wake turn the TUI does not track is covered — and drained instead
   * of rejecting the close. A drained run is audited exactly once as
   * `run.completed`. A turn that still runs when the bound expires ends the run
   * with `run.cancelled {reason: "close_timeout"}` (issue option B): the run did
   * not complete, so `run.completed` with partial counters would report a
   * finished run that spent nothing, while no terminal event at all would leave
   * the audit with an orphan `run.started`.
   *
   * `drainMs` is a test seam; production never sets it.
   */
  close(opts: { drainMs?: number } = {}): Promise<void> {
    if (this.#closePromise !== undefined) return this.#closePromise;
    this.#closed = true;
    const requested = opts.drainMs;
    const drainMs = requested !== undefined && Number.isFinite(requested) && requested >= 0
      ? requested
      : TURN_CLOSE_DRAIN_MS;
    const epoch = this.#subagentEpoch;
    this.#subagentEpoch = undefined;
    // Fast path unchanged: without a turn in flight the audit stays synchronous
    // (the async method body runs up to the first `await` when it is called).
    if (!this.#busy) {
      this.#closePromise = this.#finishClose(epoch, false);
      return this.#closePromise;
    }
    this.#turnAbort?.abort();
    this.#closePromise = (async () => {
      const drained = await this.#waitForTurn(drainMs);
      // Re-check right before the append: a turn that settled in the poll gap is
      // completed, not cancelled.
      await this.#finishClose(epoch, !drained && this.#busy);
    })();
    return this.#closePromise;
  }

  /** Terminal audit plus the ordered epoch close; the epoch closes even if the append throws. */
  async #finishClose(epoch: SubagentEpoch | undefined, cancelled: boolean): Promise<void> {
    try {
      if (cancelled) {
        this.#append("run.cancelled", {
          session: true,
          reason: "close_timeout",
          ...(this.#failedTurns === 0 ? {} : { failedTurns: this.#failedTurns }),
        });
      } else this.#appendRunCompleted();
    } finally {
      await this.#closeEpoch(epoch);
    }
  }

  /** Terminal audit of the session, audited exactly once by `close()`. */
  #appendRunCompleted(): void {
    this.#append("run.completed", {
      session: true,
      steps: this.#steps,
      turns: this.#turns,
      tokensIn: this.#tokensIn,
      tokensOut: this.#tokensOut,
      costUsd: this.#costKnown ? this.#costUsd : null,
      // #859: the run outcome stays truthful although `run.stopped` is suppressed
      // for a session-owned run (one terminal event per run); `turn.failed`
      // carries the per-turn detail.
      outcome: this.#failedTurns === 0 ? "ok" : "error",
      ...(this.#failedTurns === 0 ? {} : { failedTurns: this.#failedTurns }),
    });
  }

  /** Ordered subagent epoch close, best-effort: the runtime audits `close_timeout`. */
  async #closeEpoch(epoch: SubagentEpoch | undefined): Promise<void> {
    if (epoch === undefined) return;
    try {
      await epoch.handle.close();
    } catch {
      // Best-effort: the runtime itself audits `close_timeout`.
    }
  }
}
