import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { Auditor } from "../audit";
import { isAbortError } from "../abort";
import { SwapDeniedError, swapDelta, type SwapApprover, type SwapRequest } from "../approval";
import type { AstroConfig, CodexOAuthProviderConfig, OpenAICompatProviderConfig, PriceConfig, ProviderConfig } from "./config";
import { ConfigError, MAX_RUN_LIMIT, providerAccountRefFor, providerCredentialRefFor, quotasForPreset, teamQuotasForPreset } from "./config";
import { loadEffectiveConfig, providerIdentityFor, withDeferredReferenceErrors, type EffectiveConfig } from "../providers/profiles";
import { estimateCost, Ledger } from "../ledger";
import { CodexOAuthProvider } from "../providers/codex-oauth";
import { OpenAICompatProvider } from "../providers/openai-compat";
import { FallbackProvider, DEFAULT_PRIORITY } from "../providers/fallback-provider";
import { ProfileFallbackProvider, type ProfileChainEntry } from "../providers/profile-fallback-provider";
import { createRoutedProvider, type ModelRouting } from "../providers/model-routing";
import type { ChatMessage, CompletionRequest, CompletionResponse, ImagePart, Provider, ProviderAttemptObserver } from "../providers/types";
import type { AttachmentMeta } from "../attachments/model";
import { Registry, resolveModelCall, type ModelEntry } from "./registry";
import { sendTelemetry } from "../telemetry";
import { tracerFromEnv } from "../tracing";
import { Metrics, MetricsCollector } from "../metrics";
import { CompletionCache, cachedProvider } from "../cache";
import { loadPlugins, pluginAllowlistFromEnv, type PluginProviderFactory } from "../plugins";
import { sendAuditWebhook } from "../team";
import { resolveTaskSkill } from "../skills/executor";
import { CredentialMissingError, resolveCredentialSource, resolveCredentialValue } from "../credential-ref";
import { TurnCredentialGuard, attachCredentialIdentity, credentialIdentityOf } from "../providers/attempt";
import { Vault, vaultPath } from "../vault";
import { assertCodexCredentialsPath } from "../providers/codex-auth";
import { activeCodexVaultAccounts } from "../providers/codex-vault";
import { cardFor } from "../models/overrides";
import { PROVIDER_CATALOG } from "../providers/catalog";
import type { AuditEvent } from "../audit";
import { budgetStatus, effectiveBudget, raiseDeniedLabel, restrictBudget, BudgetExceededError, type BudgetDecider, type BudgetStatus } from "../budget";
import { EmptyCompletionError, MaxRoundsError, runSession, runMultiAgentSession, type EffectiveIdentity, type IdentityResolver, type MultiAgentSessionOptions } from "./session";
import { assertResumeIdentity, planResume, ReplayIncompleteError } from "../resume";
import { accountHasCapacity, activeLocks, moveAgentLock, recoverCrashedAgents, recoverDeadAgentLocks, AccountLockedError } from "../agent-lock";
import { NoProgressError } from "../loop-guard";
import { PermissionPendingError } from "../permissions";
import type { CallSelection } from "../call-profile";
import type { TurnObserver } from "../chat/turn-events";
import { markProviderFailure, markProviderSuccess } from "../providers/health-state";
import { reserveForCall } from "../model-cost";
import type { AgentIdentity } from "./session";
import { assertWithinQuota, type QuotaLimit } from "../quota";
import { ProviderError } from "../providers/types";
import { redactSecrets } from "../sanitize-external";
import { MCPRegistry } from "../mcp/registry";
import { headerEnvNames } from "../mcp/headers";
import { mcpTools } from "../mcp/tool";
import { ToolExecutor, type ToolApprover } from "../tools/executor";
import type { ParentSubagentRuntime } from "../subagents/types";
import { captureParentExecutionSnapshot } from "../subagents/catalog";
import { createSubagentTool } from "../tools/subagent";
import { effectiveOutputCap } from "../output-limit";
import { readFileTool } from "../tools/read-file";
import { createRunTestsTool, runCommandTool } from "../tools/run-command";
import { writeFileTool } from "../tools/write-file";
import { createMemoryWriteTool } from "../tools/memory-write";
import { loadMemory, memoryPrompt } from "../memory";
import { handoffTool } from "../tools/handoff";
import { buildChildHandoffArtifact, ChildDelegationError, ChildResumeError, ChildSessionRegistry, resolveChildResume, type ChildBrief, type ChildSessionHandle } from "../handoff/children";
import { AgentMessageBus } from "../handoff/bus";
import { createAgentMessageTool } from "../tools/agent-message";
import { createListModelCandidatesTool } from "../tools/list-model-candidates";
import { createTaskRuntimeAdapter, createTaskTool, type TaskToolDeps } from "../tools/task";
import { createWebSearchTool, webSearchSecretEnvNames } from "../tools/web-search";
import { createSearchAndReadTool } from "../tools/web-search-read";
import { createWebFetchTool } from "../tools/web-fetch";
import { TodoPlanStore, createTodoWriteTool } from "../tools/todo-write";
import { createQuestionTool, type QuestionAsker } from "../tools/question";
import { createSpawnAgentTool, readAgentsMd, spawnLimitFromConfig, spawnDeclaredChild, SpawnConcurrencyError, SpawnLimitError, SpawnRefusedError, SpawnRegistry, type SpawnToolDeps } from "../spawn";
import { matchDeclaredAgent } from "../agent-rules";
import type { ModelCandidate } from "../model-choice";
import { spawnConcurrencyCap, activeByAccount } from "../concurrency";
import { grepTool } from "../tools/grep";
import { globTool } from "../tools/glob";
import { listDirTool } from "../tools/list-dir";
import { gitDiffTool, gitStatusTool } from "../tools/git";
import { editTool } from "../tools/edit";
import { deletePathTool } from "../tools/delete-path";
import { movePathTool } from "../tools/move-path";
import { lspTool } from "../tools/lsp";
import { pipelineTool } from "../tools/pipeline";
import { configureRunCommand, resolveRunCommandMode, sandboxWarning, type RunCommandMode } from "../tools/run-command";
import { allowlistLoadEvents } from "../allowlists";
import type { Tool } from "../tools/types";
import { resolvePermissionMode, mostRestrictive, DEFAULT_APPROVAL_TIMEOUT_MS, type ActionClass, type PermissionMode } from "../permissions";
import { ensureTrustedCwd, type TrustAsk } from "../trust";
import type { NoProgressDecider } from "../loop-guard";
import {
  assertExecutableReferences,
  BrokenReferenceError,
  inventoryReferences,
  type ReferenceDescriptor,
  type ReferenceInventory,
  type ReferenceKind,
  type ReferenceReason,
} from "../providers/references";

/**
 * Message for the round limit (#473, #515): names the limit that fired and the
 * setting that controls it. A turn is one prompt; rounds are the loop valve.
 */
export function maxRoundsMessage(
  config: Pick<AstroConfig, "agent" | "run">,
  error: { limit: number; rounds: number; agentName?: string; budgetCut?: boolean },
): string {
  if (error.agentName !== undefined) {
    const field = `agents.${redactSecrets(error.agentName)}.maxSteps`;
    return `stopped here: this task did not converge — the agent reached ${error.rounds} rounds, limit "${field}" = ${error.limit}; raise "${field}" in the configuration or /config to continue`;
  }
  // `run.maxRoundsPerTurn` is the enforced key; `agent.maxSteps` is only its legacy
  // source when the new key is absent. Cite the value that actually controls the stop.
  const declared = config.run?.maxRoundsPerTurn === "unlimited"
    ? MAX_RUN_LIMIT
    : typeof config.run?.maxRoundsPerTurn === "number"
      ? config.run.maxRoundsPerTurn
      : config.agent.maxSteps;
  if (error.budgetCut === true && error.limit < declared) {
    return `stopped here: this task did not converge — the turn reached ${error.rounds} rounds, limit "run.maxRoundsPerTurn" = ${declared} lowered to ${error.limit} by the budget decision "lower effort"; raise the budget or the limit in /config to continue`;
  }
  if (config.run?.maxRoundsPerTurn === "unlimited") {
    return `stopped here: this task did not converge — the turn reached ${error.rounds} rounds, the physical cap of ${error.limit} while "run.maxRoundsPerTurn" is unlimited; raise the budget or the limit in /config to continue`;
  }
  return `stopped here: this task did not converge — the turn reached ${error.rounds} rounds, limit "run.maxRoundsPerTurn" = ${declared}; raise it in /config to continue`;
}

export interface RunRuntime {
  effective: EffectiveConfig;
  registry: Registry;
  audit: Auditor;
  ledger: Ledger;
  /** Per-turn credential guard (PL-3); required. Frozen-runtime forwarding preserves it by spread. */
  credentialGuard: TurnCredentialGuard;
}

export interface RunOptionsCommon {
  task: string;
  cwd?: string;
  env?: Record<string, string | undefined>;
  /** Provider ativo (`--provider`); ausente usa store/env/agent.model. */
  provider?: string;
  /** Tolerar config ausente (tools padrão sob `ask`) - chat/TUI. */
  allowMissingConfig?: boolean;
  /** Persistence destination for `always` shell approvals; never triggers configuration loading. */
  approvalConfigPath?: string;
  /** Resume/replay: não trocar provider por store/env sem pedido explícito. */
  ignoreStoredSelection?: boolean;
  /** Registro de métricas Prometheus (F6-1); quando presente, alimentado pelo run. */
  metrics?: Metrics;
  /** Raiz de skills do usuário (C1c); default `$ASTRO_HOME/skills`. Injetável para teste. */
  skillsUserRoot?: string;
  /** Raiz de skills do projeto; default `$ASTRO_HOME/projects/<chave>/skills` (#468). Injetável para teste/eval. */
  skillsProjectRoot?: string;
  /** Sinal de cancelamento do run (F-06); aborta a chamada em voo e para em estado seguro. */
  signal?: AbortSignal;
  /** Gate de aprovação de troca (F-19, I-08); sem ele o runtime nega (pending). Injetável para teste. */
  approveSwap?: SwapApprover;
  /** Aprovador de tools no modo `ask` (PERM-01); ausente = fail-closed (deny). Injetável para teste/CLI. */
  approveTool?: ToolApprover;
  /** Pergunta de trust da pasta no 1º open (I-11, #267); ausente = não interativo (prossegue sem persistir). */
  trustAsk?: TrustAsk;
  /** Decisor TTY de não-progresso do loop (L6, #135); ausente = para seguro (NoProgressError). */
  onNoProgress?: NoProgressDecider;
  /** Modo de permissão do run (CLI > config; #269). */
  permissionMode?: PermissionMode;
  /** Decisor TTY do esgotamento de budget (B4); ausente = não interativo (checkpoint e para). */
  onBudgetExceeded?: BudgetDecider;
  /** Run-id a retomar (F-22): reconstrói a árvore do ledger e continua do agente ativo. */
  resume?: string;
  /** Origem de um run novo criado por `astro continue` (audit/run.started). */
  continuedFrom?: { run: string; agent: string };
  /** Histórico de conversa (T1): system + turnos anteriores; o `task` é o user do turno. */
  history?: ChatMessage[];
  /** Metadado dos anexos do turno (ADR-0026); vai na mensagem `user` gerada de `task`. */
  attachments?: AttachmentMeta[];
  /** Imagens do turno (ADR-0026), só runtime; vai na mensagem `user`. */
  images?: ImagePart[];
  /** Reusa um run-id (sessão de chat): mesmo run no ledger/audit por vários turnos. */
  runId?: string;
  /** Estado compartilhado pela sessão (#476): aviso de preço ausente uma vez por modelo, entre turnos. */
  warnedNoPrice?: Set<string>;
  /** Plano do `todo_write` compartilhado pela sessão (#539): sobrevive aos turnos, nunca ao disco. */
  todoPlans?: TodoPlanStore;
  /** Q4 (#838): interactive asker for the `question` tool; absent = empty answers (Q1 fallback). */
  questionAsk?: QuestionAsker;
  /** Modelo do turno (`provider/id`); ausente usa `agent.model`. */
  model?: string;
  /**
   * The caller owns every run lifecycle event: `run.started`, `run.completed`,
   * `run.cancelled` and the terminal `run.stopped` reasons (#859).
   */
  suppressRunEvents?: boolean;
  /** Recebe deltas de texto do provider (T3); ausente = resposta única. */
  onToken?: (text: string) => void;
  /** Live turn observer (#600); absent = no event stream. */
  onTurnEvent?: TurnObserver;
  /** Unique turn id for the event stream; defaults to the run id. */
  turnId?: string;
  /** Escolha do call profile (E1–E5); ausente = defaults do modelo. */
  call?: CallSelection;
  /** `allow-critical` da CLI (ADR-0027, #391 slice 5a): realpaths que liberam o tier configurável. */
  allowCritical?: readonly string[];
  /** `allow-sensitive` da CLI (ADR-0027): promove normal para sensitive no gate/read_file. */
  allowSensitive?: readonly string[];
  /**
   * Task 9 (#773, spec §5): live parent subagent runtime handle from the chat
   * session; forwarded to the multi-agent run so its handoff guard can refuse.
   * Optional and inert until Task 10 composition.
   */
  subagents?: ParentSubagentRuntime;
}

export type RunOptions = RunOptionsCommon & (
  | { runtime: RunRuntime; configPath?: never }
  | { runtime?: never; configPath: string }
);

export interface RunReport {
  /** UUID do run (para replay/correlação com a auditoria). */
  runId: string;
  final: string;
  model: string;
  /** PL-7 (#668): ordered, deduplicated `provider/id` refs that actually served primary completions; `model` stays the requested base model. */
  servedModels: string[];
  steps: number;
  tokensIn: number;
  tokensOut: number;
  costUsd: number | null;
  ledgerPath: string;
  auditPath: string;
  agentsUsed?: string[];
  /** Status do budget no fim do run (F-05); ausente sem `budget` na config. */
  budget?: BudgetStatus;
  /** Agente de onde o run foi retomado (`resume`); ausente em run novo. */
  resumedFrom?: string;
  /** Histórico após o turno (T1): inclui tool calls, **sem** o assistant final (a sessão anexa). */
  messages?: ChatMessage[];
  /** Mensagens anexadas neste turno, antes de eventual compactação; inclui o assistant final (#367). */
  appended?: ChatMessage[];
}

const AGENT_NAME = "default";
const TASK_HASH_LENGTH = 16;

export const BUILTIN_TOOLS: readonly Tool[] = [readFileTool, writeFileTool, runCommandTool, handoffTool, grepTool, globTool, listDirTool, gitStatusTool, gitDiffTool, editTool, movePathTool, deletePathTool, lspTool, pipelineTool];

const TOOLS_BY_NAME = new Map(BUILTIN_TOOLS.map((tool) => [tool.manifest.name, tool]));
/** Env de sistema que o shell precisa; não são segredos, mesmo se o servidor MCP os declarar. */
const SYSTEM_ENV = /^(PATH|PATHEXT|HOME|USERPROFILE|SYSTEMROOT|WINDIR|TEMP|TMP|TMPDIR|SHELL|COMSPEC|LANG|LC_ALL|TERM)$/i;

/** Hash curto da tarefa: permite correlacionar execuções sem persistir o prompt. */
export function shortTaskHash(task: string): string {
  return createHash("sha256").update(task).digest("hex").slice(0, TASK_HASH_LENGTH);
}

/** Resolve caminhos relativos ao diretório de trabalho do run. */
function resolveFrom(cwd: string, path: string): string {
  return isAbsolute(path) ? path : resolve(cwd, path);
}

/** Expande "~" e "~/..." para o diretório home do usuário. */
function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/") || path.startsWith("~\\")) {
    return join(homedir(), path.slice(2));
  }
  return path;
}

interface ProviderSetup {
  provider: Provider;
  credentialRef?: string;
  quotaDomain: string;
}

function providerConfigFor(config: AstroConfig, model: ModelEntry): ProviderConfig {
  const providerConfig = config.providers[model.provider];
  if (providerConfig === undefined) {
    throw new ConfigError(`provider "${model.provider}" not found in the configuration`);
  }
  return providerConfig;
}

/**
 * Identidade do provider (F-31c) sem resolver credencial: permite montar a
 * cadeia de fallback antes de instanciar o primário.
 */
function providerIdentity(
  config: AstroConfig,
  provider: string,
): { credentialRef?: string; quotaDomain: string } {
  const providerConfig = config.providers[provider];
  if (providerConfig === undefined) {
    throw new ConfigError(`provider "${provider}" not found in the configuration`);
  }
  const quotaDomain = providerConfig.quotaDomain ?? "default";
  if (isOpenAICompat(providerConfig)) {
    return {
      ...(providerConfig.credentialRef === undefined ? {} : { credentialRef: providerConfig.credentialRef }),
      quotaDomain,
    };
  }
  if (isCodexOAuth(providerConfig)) {
    return { credentialRef: expandHome(providerConfig.credentialsPath), quotaDomain };
  }
  const rawCredentialRef = providerConfig.credentialRef;
  return {
    credentialRef: typeof rawCredentialRef === "string" && rawCredentialRef.length > 0
      ? rawCredentialRef
      : providerConfig.kind,
    quotaDomain,
  };
}

// Predicates de narrowing: PluginProviderConfig tem kind: string, que
// sobrepõe os literais dos built-ins e desativa a discriminação automática.
function isOpenAICompat(p: ProviderConfig): p is OpenAICompatProviderConfig {
  return p.kind === "openai-compat";
}

function isCodexOAuth(p: ProviderConfig): p is CodexOAuthProviderConfig {
  return p.kind === "codex-oauth";
}

/**
 * The reasoning channel follows the model card (#600): a card the catalog does
 * not declare exposes none, so the adapter never invents a reasoning line.
 */
function cardDeclaresReasoning(model: ModelEntry): boolean {
  return cardFor(`${model.provider}/${model.id}`, PROVIDER_CATALOG)?.reasoning === true;
}

/** A card that says reasoning cannot be turned off fails a toggle-off request (#754). */
function cardAllowsReasoningOff(model: ModelEntry): boolean {
  return cardFor(`${model.provider}/${model.id}`, PROVIDER_CATALOG)?.reasoningOffAllowed !== false;
}

/**
 * Instancia o provider do modelo pelo `kind`. Segredos vêm do ambiente
 * (`env[credentialRef]`) ou do cofre local (`vault:<credentialId>`), sempre em
 * memória; no Codex, do arquivo de credenciais em modo leitura.
 * Kinds de plugin (F7-1) são criados pela factory registrada pelo plugin.
 * Exportado para o bench CLI construir providers a partir da config.
 */
export function createProvider(
  config: AstroConfig,
  model: ModelEntry,
  env: Record<string, string | undefined>,
  pluginFactories: Map<string, PluginProviderFactory> = new Map(),
  /** Injetável em testes; default lê o cofre do `ASTRO_HOME` do env. */
  vault: Vault = new Vault(vaultPath(env)),
  /** Observador de cada tentativa (audit `provider.attempt`); plugins não recebem. */
  onAttempt?: ProviderAttemptObserver,
  /** Turn-scoped credential guard (PL-3) forwarded to credential-consuming leaves. */
  credentialGuard?: TurnCredentialGuard,
): ProviderSetup {
  const providerConfig = providerConfigFor(config, model);
  const { credentialRef, quotaDomain } = providerIdentity(config, model.provider);

  if (isOpenAICompat(providerConfig)) {
    const source = credentialRef === undefined
      ? undefined
      : resolveCredentialSource(credentialRef, env, vault);
    const apiKey = source?.value;
    if (credentialRef !== undefined && (apiKey === undefined || apiKey.length === 0)) {
      // #510: erro tipado com code + próximo passo; nomeia só o ref, nunca o valor (I-03)
      throw new CredentialMissingError(credentialRef, model.provider);
    }

    return {
      provider: new OpenAICompatProvider({
        baseUrl: providerConfig.baseUrl,
        ...(apiKey === undefined ? {} : { apiKey }),
        ...(source?.revision === undefined ? {} : { credentialRevision: source.revision }),
        ...(providerConfig.headers === undefined ? {} : { headers: providerConfig.headers }),
        ...(providerConfig.timeoutMs === undefined ? {} : { timeoutMs: providerConfig.timeoutMs }),
        ...(providerConfig.chunkTimeoutMs === undefined ? {} : { chunkTimeoutMs: providerConfig.chunkTimeoutMs }),
        ...(providerConfig.streamTimeoutMs === undefined ? {} : { streamTimeoutMs: providerConfig.streamTimeoutMs }),
        providerName: model.provider,
        ...(model.call === undefined ? {} : { call: model.call }),
        reasoning: cardDeclaresReasoning(model),
        reasoningOffAllowed: cardAllowsReasoningOff(model),
        ...(onAttempt === undefined ? {} : { onAttempt }),
      }),
      ...(credentialRef === undefined ? {} : { credentialRef }),
      quotaDomain,
    };
  }

  if (isCodexOAuth(providerConfig)) {
    const credentialsPath = credentialRef;
    if (credentialsPath === undefined) {
      throw new ConfigError(`provider "${model.provider}" without credentialsPath`);
    }
    return {
      provider: new CodexOAuthProvider({
        credentialsPath,
        vault,
        ...(providerConfig.baseUrl === undefined ? {} : { baseUrl: providerConfig.baseUrl }),
        ...(providerConfig.headers === undefined ? {} : { headers: providerConfig.headers }),
        ...(providerConfig.timeoutMs === undefined ? {} : { timeoutMs: providerConfig.timeoutMs }),
        ...(providerConfig.chunkTimeoutMs === undefined ? {} : { chunkTimeoutMs: providerConfig.chunkTimeoutMs }),
        ...(providerConfig.streamTimeoutMs === undefined ? {} : { streamTimeoutMs: providerConfig.streamTimeoutMs }),
        providerName: model.provider,
        ...(model.call === undefined ? {} : { call: model.call }),
        reasoning: cardDeclaresReasoning(model),
        reasoningOffAllowed: cardAllowsReasoningOff(model),
        ...(onAttempt === undefined ? {} : { onAttempt }),
        ...(credentialGuard === undefined ? {} : { credentialGuard }),
      }),
      credentialRef,
      quotaDomain,
    };
  }

  // Provider de plugin (F7-1): factory keyed por kind
  const factory = pluginFactories.get(providerConfig.kind);
  if (factory === undefined) {
    throw new ConfigError(
      `provider "${model.provider}" uses kind "${providerConfig.kind}" without a factory; ` +
        `register a plugin that exports that kind`,
    );
  }
  return {
    provider: factory.create(providerConfig, env),
    credentialRef,
    quotaDomain,
  };
}

/**
 * Resolve a identidade efetiva (F-31d) para o ledger e a quota. O preço vem do
 * Registry (com override global de pricing); provider desconhecido é erro de
 * config, não identidade silenciosa.
 */
function identityResolver(config: AstroConfig, registry: Registry): IdentityResolver {
  return (provider: string, model: string): EffectiveIdentity | undefined => {
    // Provider de plugin pode devolver um nome próprio fora da config; nesse
    // caso a sessão mantém a identidade base (comportamento anterior).
    if (!Object.hasOwn(config.providers, provider)) return undefined;
    const { credentialRef, quotaDomain } = providerIdentity(config, provider);
    const price = registry.get(`${provider}/${model}`)?.price;
    return {
      provider,
      model,
      ...(credentialRef === undefined ? {} : { credentialRef }),
      quotaDomain,
      ...(price === undefined ? {} : { price }),
    };
  };
}

/** Cap on the audited `sourceRef`; anything longer is treated as absent (#1011). */
const MAX_SOURCE_REF_LENGTH = 200;

/**
 * Cria o provider com audit verídico e quota no domínio de destino (F-31d).
 * `credential.acquired` só sai quando a credencial é resolvida de fato; a quota
 * é checada por entry, antes da chamada, permitindo pular o profile esgotado.
 */
function createGuardedProvider(
  config: AstroConfig,
  model: ModelEntry,
  env: Record<string, string | undefined>,
  pluginFactories: Map<string, PluginProviderFactory>,
  audit: Auditor,
  run: string,
  ledger: Ledger,
  quotaLimits: Record<string, QuotaLimit> | undefined,
  profile?: string,
  agentName?: () => string,
  credentialGuard?: TurnCredentialGuard,
  /** PL-3: leaves are recaptured per logical call, so `credential.acquired` is logged once per destination per run. */
  acquiredLog?: Set<string>,
): Provider {
  const onAttempt: ProviderAttemptObserver = (event) => {
    audit.append({
      run,
      agent: agentName?.() ?? AGENT_NAME,
      tipo: "provider.attempt",
      payload: {
        provider: model.provider,
        model: model.id,
        attempt: event.attempt,
        durationMs: event.durationMs,
        outcome: event.outcome,
        ...(event.errorClass === undefined ? {} : { errorClass: event.errorClass }),
        ...(event.phase === undefined ? {} : { phase: event.phase }),
        ...(profile === undefined ? {} : { profile }),
      },
    });
  };
  const setup = createProvider(config, model, env, pluginFactories, undefined, onAttempt, credentialGuard);
  const acquiredKey = `${run}|${model.provider}|${profile ?? ""}`;
  if (acquiredLog === undefined || !acquiredLog.has(acquiredKey)) {
    acquiredLog?.add(acquiredKey);
    // The account identity stays `credentialRef` (the lock and the ledger join on
    // the same value, PL-3). The source that actually serves the turn is an extra
    // field, resolved once per run because the event is deduped above (#1005). It
    // comes from the provider contract, and the audit is not the place to fail a
    // run (I-04): a provider that cannot name its source loses the field only.
    let sourceRef: string | undefined;
    try {
      // Plugin factories are not typechecked, so the value is checked at runtime
      // too: only a bounded non-empty string reaches the audit — sanitize redacts
      // but does not truncate, so an over-long value is treated as absent (#1011).
      const candidate = setup.provider.credentialSourceRef?.();
      sourceRef = typeof candidate === "string" && candidate.length > 0 && candidate.length <= MAX_SOURCE_REF_LENGTH
        ? candidate
        : undefined;
    } catch {
      sourceRef = undefined;
    }
    audit.append({
      run,
      agent: agentName?.() ?? AGENT_NAME,
      tipo: "credential.acquired",
      payload: {
        provider: model.provider,
        ...(setup.credentialRef === undefined ? {} : { credentialRef: setup.credentialRef }),
        ...(sourceRef === undefined ? {} : { sourceRef }),
        quotaDomain: setup.quotaDomain,
        ...(profile === undefined ? {} : { profile }),
      },
    });
  }
  // PL-3: forward the leaf's private capture so the attempt wrapper can run it
  // through the turn guard before the request (never serialized, I-03).
  const identity = credentialIdentityOf(setup.provider);
  const wrapper: Provider = {
    complete: async (req, signal) => {
      // PL-3: guard the leaf on paths without a C6/profile wrapper too; a
      // changed credential rejects before any fetch.
      if (credentialGuard !== undefined && setup.credentialRef !== undefined && identity !== undefined) {
        credentialGuard.capture({
          ref: setup.credentialRef,
          quotaDomain: setup.quotaDomain ?? "default",
          read: () => identity,
        });
      }
      if (quotaLimits !== undefined) assertWithinQuota(ledger, quotaLimits, setup.quotaDomain);
      try {
        const response = await setup.provider.complete(req, signal);
        markProviderSuccess(model.provider);
        return response;
      } catch (error) {
        if (!isAbortError(error, signal)) {
          markProviderFailure(model.provider, error instanceof ProviderError ? error.errClass : "invalid_request");
        }
        throw error;
      }
    },
  };
  return wrapper;
}

/**
 * Memoiza a criação do provider na primeira chamada (F-31c). Falha de fábrica
 * não fica cacheada: o próximo completion tenta de novo.
 */
function memoizedCreate(create: () => Provider): () => Provider {
  let provider: Provider | undefined;
  return () => (provider ??= create());
}

/**
 * PL-3: only leaves that actually capture a credential (openai-compat with a
 * credentialRef, codex-oauth) are recreated per logical call; other leaves
 * (plugins, keyless) have nothing to recapture and stay memoized (F-31c).
 */
function consumesCredential(providerName: string, config: AstroConfig): boolean {
  const provider = config.providers[providerName];
  if (provider === undefined) return false;
  if (isCodexOAuth(provider)) return true;
  return isOpenAICompat(provider) && provider.credentialRef !== undefined && provider.credentialRef.length > 0;
}

/**
 * F-31c lazy leaf, created on first use. PL-3: a credential-consuming leaf is
 * recreated on every logical call so the turn guard recaptures a fresh
 * endpoint+credential; a credential-less leaf (nothing to guard) stays
 * memoized across calls.
 */
function lazyLeaf(providerName: string, config: AstroConfig, create: () => Provider): Provider {
  const factory = consumesCredential(providerName, config) ? create : memoizedCreate(create);
  return { complete: (req, signal) => factory().complete(req, signal) };
}

/**
 * Confere o kind do provider base sem instanciar (F-31c): factory de plugin
 * ausente deve falhar no startup, como antes da criação preguiçosa.
 */
function assertProviderKind(
  config: AstroConfig,
  model: ModelEntry,
  pluginFactories: Map<string, PluginProviderFactory>,
): void {
  const providerConfig = providerConfigFor(config, model);
  if (isOpenAICompat(providerConfig) || isCodexOAuth(providerConfig)) return;
  if (pluginFactories.has(providerConfig.kind)) return;
  throw new ConfigError(
    `provider "${model.provider}" uses kind "${providerConfig.kind}" without a factory; ` +
      `register a plugin that exports that kind`,
  );
}

/**
 * Custo do provider que atendeu, com o mesmo preço curado que o ledger usa
 * (D-10). Sem preço, o callback devolve `null` e o audit omite `costUsd`.
 */
function auditedCost(
  entryName: string,
  modelId: string,
  priceOf: (provider: string, model: string) => PriceConfig | undefined,
): (response: CompletionResponse) => number | null {
  return (response) => estimateCost(
    response.usage.inputTokens,
    response.usage.outputTokens,
    priceOf(response.provider ?? entryName, response.model ?? modelId),
  );
}

/**
 * Resolves a fallback destination as a `ModelEntry`. A declared destination keeps
 * its own card call profile; only when the destination is not declared does the
 * primary's call get dropped, because another provider's parameter path would
 * break the request (#961).
 */
export function fallbackModelFor(config: AstroConfig, provider: string, primary: ModelEntry): ModelEntry {
  const destination = config.models.find((entry) => entry.provider === provider && entry.id === primary.id);
  if (destination === undefined) {
    const { call: _primaryCall, ...withoutCall } = primary;
    return { ...withoutCall, provider };
  }
  const call = resolveModelCall(destination.call, cardFor(`${provider}/${destination.id}`, PROVIDER_CATALOG), destination.id);
  return {
    ...destination,
    status: destination.status ?? "active",
    ...(call === undefined ? {} : { call }),
  };
}

/**
 * Cadeia C6 de um modelo (F-31c), com providers criados sob demanda. Com
 * `profile`, a cadeia é sempre montada (mesmo sem fallback de provider) para
 * aplicar o retry da F-01 e atribuir `provider.*` ao profile.
 */
function providerChain(
  config: AstroConfig,
  model: ModelEntry,
  env: Record<string, string | undefined>,
  pluginFactories: Map<string, PluginProviderFactory>,
  audit: Auditor,
  run: string,
  ledger: Ledger,
  quotaLimits: Record<string, QuotaLimit> | undefined,
  profile?: string,
  approveSwap?: SwapApprover,
  agentName?: () => string,
  priceOf?: (provider: string, model: string) => PriceConfig | undefined,
  credentialGuard?: TurnCredentialGuard,
  acquiredLog?: Set<string>,
): Provider {
  const primaryConfig = config.providers[model.provider];
  const entryCredential = (name: string): { credentialRef?: string } => {
    const provider = config.providers[name];
    const credentialRef = provider === undefined ? undefined : providerCredentialRefFor(provider);
    return credentialRef === undefined ? {} : { credentialRef };
  };
  const agentId = (): string => agentName?.() ?? AGENT_NAME;
  const currentAccountFor = (): string | undefined => {
    const runKey = redactSecrets(run);
    const agentKey = redactSecrets(agentId());
    return activeLocks(ledger).find((lock) => lock.run === runKey && lock.agent_id === agentKey)?.accountRef;
  };
  const canUseAccountFor = (entry: { accountRef?: string }): boolean => {
    if (entry.accountRef === undefined) return true;
    const runKey = redactSecrets(run);
    const agentKey = redactSecrets(agentId());
    return accountHasCapacity(ledger, entry.accountRef, { run: runKey, agent_id: agentKey }, spawnConcurrencyCap(config).cap);
  };
  const entryQuota = (name: string): { quotaDomain?: string } => {
    if (config.providers[name] === undefined) return {};
    return { quotaDomain: providerIdentity(config, name).quotaDomain };
  };
  // PL-3: credential-consuming destinations are recreated per logical call for a
  // fresh capture; credential-less leaves stay memoized (F-31c).
  const leafFactory = (name: string, m: ModelEntry): () => Provider => {
    const create = () => createGuardedProvider(
      config, m, env, pluginFactories, audit, run, ledger, quotaLimits, profile, agentName, credentialGuard, acquiredLog,
    );
    return consumesCredential(name, config) ? create : memoizedCreate(create);
  };
  return new FallbackProvider({
    providers: [
      {
        name: model.provider,
        priority: primaryConfig?.priority ?? DEFAULT_PRIORITY,
        ...entryCredential(model.provider),
        ...entryQuota(model.provider),
        ...(primaryConfig === undefined ? {} : { accountRef: providerAccountRefFor(model.provider, primaryConfig) }),
        ...(priceOf === undefined ? {} : { costUsd: auditedCost(model.provider, model.id, priceOf) }),
        create: leafFactory(model.provider, model),
      },
      ...(primaryConfig?.fallback ?? []).map((name) => {
        const fallbackModel = fallbackModelFor(config, name, model);
        return {
          name,
          priority: config.providers[name]?.priority ?? DEFAULT_PRIORITY,
          ...entryCredential(name),
          ...entryQuota(name),
          ...(config.providers[name] === undefined ? {} : { accountRef: providerAccountRefFor(name, config.providers[name]!) }),
          ...(priceOf === undefined ? {} : { costUsd: auditedCost(name, fallbackModel.id, priceOf) }),
          create: leafFactory(name, fallbackModel),
        };
      }),
    ],
    ...(credentialGuard === undefined ? {} : { credentialGuard }),
    maxRetries: primaryConfig?.maxRetries,
    retryBackoffMs: primaryConfig?.retryBackoffMs,
    audit,
    run,
    ...(profile === undefined ? {} : { profile }),
    ...(approveSwap === undefined ? {} : { approveSwap }),
    currentAccount: currentAccountFor,
    canUseAccount: canUseAccountFor,
    moveAccount: (entry, reason) => moveAgentLock(ledger, audit, {
      run,
      agent_id: agentId(),
      provider: entry.name,
      model: model.id,
      ...(entry.credentialRef === undefined ? {} : { credentialRef: entry.credentialRef }),
      ...(profile === undefined ? {} : { profile }),
      reason,
      maxConcurrent: spawnConcurrencyCap(config).cap,
    }),
    ...(agentName === undefined ? {} : { agentName }),
  });
}
/** Valida as tools pedidas pelo agente e devolve as instâncias correspondentes. */
function resolveTools(
  agentTools: readonly string[],
  toolsByName: Map<string, Tool>,
  warn?: (message: string) => void,
): Tool[] {
  return agentTools.flatMap((name) => {
    const tool = toolsByName.get(name);
    if (tool !== undefined) return [tool];
    // Tool MCP que não conectou fica indisponível, sem derrubar a sessão (C2, #56).
    if (name.startsWith("mcp__") && warn !== undefined) {
      warn(`MCP tool "${name}" unavailable; continuing without it`);
      return [];
    }
    throw new ConfigError(
      `invalid config: unknown tool "${name}" in "agent.tools" ` +
        `(available: ${[...toolsByName.keys()].join(", ")})`,
    );
  });
}

/**
 * Executa uma tarefa ponta a ponta: carrega a config, cria auditoria/ledger,
 * instancia provider e tools, roda a sessão e devolve um relatório do run.
 */
/** AGENTS.md do projeto entra no system prompt e sobrevive à compactação (CMP-8). */
function projectSystemPrompt(config: AstroConfig, cwd: string, memory?: string): string | undefined {
  const parts = [config.agent.systemPrompt, readAgentsMd(cwd), memory]
    .filter((part): part is string => part !== undefined && part.length > 0);
  return parts.length === 0 ? undefined : parts.join("\n\n");
}

/** One-line notice for a CLI run whose shell executes on the host (ADR-0034, planned). */
export function hostShellNotice(tools: readonly string[], mode: RunCommandMode, suppressed?: boolean): string | undefined {
  if (suppressed === true || mode !== "host" || !tools.includes("run_command")) return undefined;
  return "warning: the shell runs on the host with per-command approval; the Docker sandbox is inactive (ADR-0034)";
}

/** Creates per-run forwarding facades without mutating the shared frozen objects. */
function frozenRuntimeWithForwarding(
  runtime: RunRuntime,
  collector: MetricsCollector | undefined,
  webhookUrl: string | undefined,
): RunRuntime {
  if (collector === undefined && webhookUrl === undefined) return runtime;
  const onEvent = (event: AuditEvent): void => {
    collector?.onAuditEvent(event);
    if (webhookUrl !== undefined) void sendAuditWebhook(webhookUrl, event);
  };
  const append = runtime.audit.append.bind(runtime.audit);
  const record = runtime.ledger.record.bind(runtime.ledger);
  const forwardedAppend: Auditor["append"] = (...args) => {
    const event = append(...args);
    onEvent(event);
    return event;
  };
  const forwardedRecord: Ledger["record"] = (...args) => {
    const entry = record(...args);
    collector?.onLedgerRecord(entry);
    return entry;
  };
  const audit = new Proxy(runtime.audit, {
    get(target, property, receiver) {
      if (property === "append") return forwardedAppend;
      const value: unknown = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const ledger = collector === undefined ? runtime.ledger : new Proxy(runtime.ledger, {
    get(target, property, receiver) {
      if (property === "record") return forwardedRecord;
      const value: unknown = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { ...runtime, audit, ledger };
}

function legacyCredentialPointer(
  references: Pick<ReferenceInventory, "sources">,
  pointer: string,
): string | undefined {
  const parts = pointer.split("/");
  if (parts[1] !== "providers" || parts.length !== 4) return undefined;
  const provider = parts[2]!.replaceAll("~1", "/").replaceAll("~0", "~");
  const profiles = references.sources.store?.value.profiles;
  if (!Array.isArray(profiles)) return undefined;
  const index = profiles.findIndex((profile) =>
    typeof profile === "object" && profile !== null && (profile as { id?: unknown }).id === provider);
  return index < 0 ? undefined : `/profiles/${index}/${parts[3]}`;
}

function referenceFailure(
  references: Pick<ReferenceInventory, "descriptors" | "sources">,
  input: { kind: ReferenceKind; pointer: string; displayRef: string | undefined; reason: ReferenceReason },
): BrokenReferenceError {
  const candidates = references.descriptors.filter((descriptor) => descriptor.executable && descriptor.kind === input.kind);
  const exact = candidates.find((descriptor) => descriptor.pointer === input.pointer
    && (input.kind === "credential" || input.displayRef === undefined || descriptor.displayRef === input.displayRef));
  const identityPointer = input.kind === "credential" ? legacyCredentialPointer(references, input.pointer) : undefined;
  const identity = identityPointer === undefined
    ? undefined
    : candidates.find((descriptor) => descriptor.pointer === identityPointer);
  const field = input.pointer.split("/").at(-1);
  const sameField = input.kind === "credential"
    ? candidates.filter((descriptor) => descriptor.pointer.endsWith(`/${field}`))
    : [];
  const existing = exact ?? identity
    ?? (sameField.length === 1 ? sameField[0] : sameField.find((descriptor) => descriptor.displayRef === input.displayRef));
  const source = existing?.source
    ?? references.sources.project?.source
    ?? references.sources.global?.source
    ?? references.sources.store?.source
    ?? "astro.config.json";
  const descriptor: ReferenceDescriptor & { reason: ReferenceReason } = {
    kind: input.kind,
    layer: existing?.layer ?? "project",
    source,
    pointer: existing?.pointer ?? input.pointer,
    displayRef: existing?.displayRef ?? input.displayRef,
    executable: true,
    reason: input.reason,
  };
  return new BrokenReferenceError(descriptor);
}

function assertModelReference(
  effective: EffectiveConfig,
  registry: Registry,
  ref: string,
  pointer = "/agent/model",
): ModelEntry {
  const model = registry.get(ref);
  if (model === undefined) throw referenceFailure(effective.references, { kind: "model", pointer, displayRef: ref, reason: "missing" });
  if (model.status !== "active") throw referenceFailure(effective.references, { kind: "model", pointer, displayRef: ref, reason: "inactive" });
  return model;
}

function assertCredentialAvailable(
  effective: EffectiveConfig,
  config: AstroConfig,
  model: ModelEntry,
  env: Record<string, string | undefined>,
  profileName: string | undefined,
  references: Pick<ReferenceInventory, "descriptors" | "sources"> = effective.references,
): void {
  const provider = config.providers[model.provider];
  if (provider === undefined) return;
  const profile = profileName === undefined ? undefined : config.modelPool?.[profileName];
  // PL-4 factory failures still advance through an explicitly configured fallback chain.
  if ((provider.fallback?.length ?? 0) > 0 || (profile?.fallback?.length ?? 0) > 0) return;
  const pointerName = model.provider.replaceAll("~", "~0").replaceAll("/", "~1");
  if (isOpenAICompat(provider) && provider.credentialRef !== undefined) {
    const pointer = `/providers/${pointerName}/credentialRef`;
    let value: string | undefined;
    try {
      value = resolveCredentialValue(provider.credentialRef, env, new Vault(vaultPath(env)));
    } catch {
      throw referenceFailure(references, { kind: "credential", pointer, displayRef: provider.credentialRef, reason: "missing" });
    }
    if (value === undefined || value.length === 0) {
      throw referenceFailure(references, { kind: "credential", pointer, displayRef: provider.credentialRef, reason: "missing" });
    }
  }
  if (isCodexOAuth(provider)) {
    // ADR-0043: the vault grant is the credential; the CLI file is only the fallback
    // when the vault holds no entry. A present-but-unusable grant or two active
    // grants are provider errors (auth) with the vault path, not broken references.
    let hasGrant = false;
    const vault = new Vault(vaultPath(env));
    try {
      hasGrant = activeCodexVaultAccounts(vault).length > 0;
    } catch {
      // An unreadable vault is a credential condition, not a broken reference:
      // telling the user to install the Codex CLI points at the wrong fix (#1006).
      throw new ProviderError("auth", `the Codex vault at ${vault.path} is unreadable; repair or remove it`);
    }
    const credentialsPath = providerCredentialRefFor(provider);
    if (!hasGrant) {
      if (credentialsPath === undefined || !existsSync(credentialsPath)) {
        throw referenceFailure(references, {
          kind: "credential",
          pointer: `/providers/${pointerName}/credentialsPath`,
          displayRef: credentialsPath,
          reason: "missing",
        });
      }
      // It exists, so the login rules apply: a directory or an unreadable file is
      // the credential that is unusable, not a reference that is missing (#1006).
      // The declared string is reported, the expanded one is inspected, so the
      // message matches what the user wrote in the config.
      assertCodexCredentialsPath(credentialsPath, provider.credentialsPath ?? credentialsPath);
    }
  }
}

export async function runTask(opts: RunOptions): Promise<RunReport> {
  if (opts.runtime === undefined) return runTaskWithRuntime(opts);
  const collector = opts.metrics === undefined ? undefined : new MetricsCollector(opts.metrics);
  const runtime = frozenRuntimeWithForwarding(
    opts.runtime,
    collector,
    opts.runtime.effective.config.team?.auditWebhook,
  );
  return runTaskWithRuntime({ ...opts, runtime });
}

async function runTaskWithRuntime(opts: RunOptions): Promise<RunReport> {
  const cwd = opts.cwd ?? process.cwd();
  const env = opts.env ?? process.env;
  const effective = opts.runtime === undefined
    ? loadEffectiveConfig(opts.configPath, withDeferredReferenceErrors({
        env,
        ...(opts.provider === undefined ? {} : { provider: opts.provider }),
        ...(opts.allowMissingConfig === true ? { allowMissing: true } : {}),
        ...(opts.ignoreStoredSelection === true || opts.resume !== undefined ? { ignoreStoredSelection: true } : {}),
        ...(opts.model === undefined ? {} : { selectedModel: opts.model }),
      }))
    : opts.runtime.effective;
  const config = effective.config;
  const registry = opts.runtime?.registry ?? new Registry(config);
  // PL-7 (#668): frozen snapshot of the declared model refs for this run; the
  // session loops validate collected served identities against it, so collection
  // and rendering never consult a reloaded registry.
  const servedCatalog: ReadonlySet<string> = new Set(registry.list().map((entry) => `${entry.provider}/${entry.id}`));
  if (opts.resume === undefined) assertExecutableReferences(effective.references);
  const identityFor = (m: ModelEntry): AgentIdentity => {
    const identity = providerIdentity(config, m.provider);
    return {
      provider: m.provider,
      ...(identity.credentialRef === undefined ? {} : { credentialRef: identity.credentialRef }),
    };
  };
  /** Round ceiling for a turn (P0): `run.maxRoundsPerTurn`, capped physically so a
   * pathological loop cannot run forever (I-17); a human turn never reaches the cap. */
  const sessionMaxRounds = config.run?.maxRoundsPerTurn === "unlimited"
    ? MAX_RUN_LIMIT
    : (config.run?.maxRoundsPerTurn ?? config.agent.maxSteps);

  // Sandbox do run_command (F4-6): modo resolvido antes de qualquer execução
  // Host é o default (#599): sem probe de Docker. `sandbox: true`/`"docker"` mantém
  // o container explícito; `false` desliga.
  const runCommandMode = resolveRunCommandMode(config.tools?.run_command?.sandbox);
  const sandboxNotice = runCommandMode === "disabled" ? sandboxWarning(false) : undefined;
  if (sandboxNotice !== undefined && opts.suppressRunEvents !== true) console.warn(`warning: ${sandboxNotice}`);
  if (runCommandMode === "host") {
    const notice = hostShellNotice(config.agent.tools, runCommandMode, opts.suppressRunEvents);
    if (notice !== undefined) console.warn(notice);
  }

  const ledgerPath = resolveFrom(cwd, config.paths.ledger);
  const auditPath = resolveFrom(cwd, config.paths.audit);
  // Métricas Prometheus (F6-1) + webhook de auditoria (F7-5): callbacks compostos
  const collector = opts.runtime === undefined && opts.metrics !== undefined ? new MetricsCollector(opts.metrics) : undefined;
  const webhookUrl = opts.runtime === undefined ? config.team?.auditWebhook : undefined;
  const ledger = opts.runtime?.ledger ?? new Ledger(ledgerPath, {
    ...(collector === undefined ? {} : { onRecord: collector.onLedgerRecord }),
    ...(opts.warnedNoPrice === undefined ? {} : { warnedNoPrice: opts.warnedNoPrice }),
  });
  // PL-3: one credential guard per turn/run; leaves are recaptured per logical call.
  const credentialGuard = opts.runtime?.credentialGuard ?? new TurnCredentialGuard();
  const acquiredLog = new Set<string>();
  const onEvent =
    collector === undefined && webhookUrl === undefined
      ? undefined
      : (event: AuditEvent): void => {
          collector?.onAuditEvent(event);
          if (webhookUrl !== undefined) void sendAuditWebhook(webhookUrl, event);
        };
  const audit = opts.runtime?.audit ?? new Auditor(auditPath, ...(onEvent === undefined ? [] : [{ onEvent }]));
  // A4: crash duro de um processo anterior não pode deixar a conta cativa para
  // sempre. Só locks de PID comprovadamente morto são liberados. O run que está
  // sendo retomado fica de fora: sua recuperação só ocorre depois da validação
  // de modelo/identidade, para não gravar crash_recovered em resume rejeitado.
  recoverDeadAgentLocks(ledger, audit, undefined, opts.resume === undefined ? {} : { excludeRun: opts.resume });

  if (opts.runId !== undefined && opts.resume !== undefined) {
    throw new ConfigError("runId and resume are mutually exclusive");
  }
  if (opts.model !== undefined && opts.resume !== undefined) {
    throw new ConfigError("model and resume are mutually exclusive");
  }
  const run = opts.runId ?? opts.resume ?? randomUUID();
  // Allowlists da CLI (ADR-0027 slice 5a): audit de load por entrada, sem conteúdo (I-03).
  for (const ev of allowlistLoadEvents({ allowCritical: opts.allowCritical, allowSensitive: opts.allowSensitive }, cwd)) {
    audit.append({ run, agent: AGENT_NAME, tipo: "security.allowlist_applied", payload: { ...ev } });
  }
  // Trust por pasta (I-11, #267): 1º open pergunta no TTY e persiste; negar para o run; sem TTY segue sem gravar.
  const cwdTrusted = await ensureTrustedCwd(cwd, {
    ask: opts.trustAsk,
    onDecision: (folder, decision) => audit.append({ run, agent: AGENT_NAME, tipo: "trust.decision", payload: { folder, decision } }),
  });
  // Plugins locais (#255, P0): só depois do trust/aprovação. Sem TTY e pasta
  // não confiável, o módulo não é importado (config não executa código).
  const loaded = await loadPlugins(config.plugins ?? [], {
    allowlist: pluginAllowlistFromEnv(env),
    localTrusted: cwdTrusted,
    baseDir: cwd,
  });
  /** Gate auditado (F-19): sem approver do caller a decisão é "pending" (não bloqueia TTY). */
  const approveSwap: SwapApprover = async (request) => {
    const from = registry.get(`${request.from.provider}/${request.from.model ?? ""}`);
    const to = registry.get(`${request.to.provider}/${request.to.model ?? ""}`);
    const enriched: SwapRequest = { ...request, ...swapDelta(from, to) };
    const agent = enriched.agent ?? AGENT_NAME;
    const payload = { from: enriched.from, to: enriched.to, reason: enriched.reason, costDeltaUsd: enriched.costDeltaUsd, capabilityDelta: enriched.capabilityDelta };
    audit.append({ run, agent, tipo: "swap.requested", payload });
    if (opts.approveSwap === undefined) {
      audit.append({ run, agent, tipo: "swap.pending", payload });
      throw new SwapDeniedError(enriched, "pending");
    }
    let approved: boolean;
    try {
      approved = await opts.approveSwap(enriched);
    } catch (error) {
      // Approver que lança não deixa decisão sem evento (I-04): nega e para
      if (error instanceof SwapDeniedError) throw error;
      audit.append({ run, agent, tipo: "swap.denied",
        payload: { ...payload, error: error instanceof Error ? error.name : "unknown" } });
      throw new SwapDeniedError(enriched, "denied");
    }
    audit.append({ run, agent, tipo: approved ? "swap.approved" : "swap.denied", payload });
    return approved;
  };
  const configuredModelRef = opts.model ?? config.agent.model;
  let model = opts.resume === undefined
    ? assertModelReference(effective, registry, configuredModelRef)
    : registry.get(configuredModelRef);
  const hasAgents = config.agents !== undefined && Object.keys(config.agents).length > 0;
  /** Só o caminho multi-agent tem handoff/limpeza de spawns; chat/single não usa spawn. */
  const multiAgentRun = opts.history === undefined && opts.model === undefined && hasAgents;
  let resumed: ReturnType<typeof planResume> | undefined;
  let resumedModel: ModelEntry | undefined;
  let resumedProfile: string | undefined;
  if (opts.resume !== undefined) {
    resumed = planResume(ledger, run);
    const agentId = resumed.agent.agent_id;
    if (resumed.agent.model === undefined) {
      throw new ReplayIncompleteError(`agent "${agentId}" has no recorded model; replay incomplete`);
    }
    if (resumed.agent.provider !== undefined) {
      const ledgerRef = `${resumed.agent.provider}/${resumed.agent.model}`;
      const resumeInventory = inventoryReferences({
        ...effective.references.sources,
        selection: { ...effective.references.sources.selection, ignoreStoredSelection: true, selectedModel: ledgerRef },
      });
      assertExecutableReferences(resumeInventory);
      const ledgerModel = assertModelReference(effective, registry, ledgerRef);
      model ??= ledgerModel;
    } else {
      assertExecutableReferences(effective.references);
    }
    if (model === undefined) model = assertModelReference(effective, registry, configuredModelRef);
    if (!hasAgents) {
      if (agentId !== AGENT_NAME) {
        throw new ReplayIncompleteError(`run "${run}" belongs to agent "${agentId}", but the config has no agents; replay incomplete`);
      }
      if (resumed.agent.model !== model.id) {
        throw new ReplayIncompleteError(`the model of agent "${agentId}" changed (recorded "${resumed.agent.model}", config "${model.id}"); replay incomplete`);
      }
      assertResumeIdentity(resumed.agent, identityFor(model), ledger, run, spawnConcurrencyCap(config).cap);
      resumedModel = model;
    } else {
      const agent = config.agents?.[agentId];
      if (agent === undefined) {
        throw new ReplayIncompleteError(`agent "${agentId}" of the run no longer exists in the configuration; replay incomplete`);
      }
      const resolved = registry.resolveModel(agent);
      if (resumed.agent.model !== resolved.id) {
        throw new ReplayIncompleteError(`the model of agent "${agentId}" changed (recorded "${resumed.agent.model}", config "${resolved.id}"); replay incomplete`);
      }
      assertResumeIdentity(resumed.agent, identityFor(resolved), ledger, run, spawnConcurrencyCap(config).cap);
      resumedModel = resolved;
      resumedProfile = agent.profile;
    }
    // A4/§11.5: órfãos do crash perdem o lock antes de o agente ser recriado.
    recoverCrashedAgents(ledger, audit, run);
  }
  if (model === undefined) model = assertModelReference(effective, registry, configuredModelRef);
  const baseModel = resumedModel ?? model;
  const baseProfile = resumedProfile ?? (opts.model === undefined ? config.agent.profile : undefined);
  const entryAgent = opts.resume === undefined && multiAgentRun
    ? config.agents?.[config.agent.entryAgent ?? "planner"]
    : undefined;
  const credentialModel = entryAgent === undefined ? baseModel : registry.resolveModel(entryAgent);
  const credentialProfile = entryAgent === undefined ? baseProfile : entryAgent.profile;
  assertCredentialAvailable(effective, config, credentialModel, env, credentialProfile);
  const usedProvider = baseModel.provider;
  const usedIdentity = providerIdentity(config, usedProvider);
  const { providerSource: usedSource, providerSelection: usedSelection } = providerIdentityFor(effective, usedProvider);
  if (opts.suppressRunEvents !== true) audit.append({
    run,
    agent: AGENT_NAME,
    tipo: "run.started",
    payload: {
      taskHash: shortTaskHash(opts.task),
      model: `${baseModel.provider}/${baseModel.id}`,
      provider: usedProvider,
      ...(usedIdentity.credentialRef === undefined ? {} : { credentialRef: usedIdentity.credentialRef }),
      providerSource: usedSource,
      providerSelection: usedSelection,
      ...(baseProfile === undefined ? {} : { profile: baseProfile }),
      ...(resumed === undefined ? {} : { resumedFrom: resumed.agent.agent_id }),
      ...(opts.continuedFrom === undefined ? {} : { continuedFrom: opts.continuedFrom }),
    },
  });

  const { credentialRef, quotaDomain } = providerIdentity(config, model.provider);
  // Memória persistida (#532): lida no início do run, redigida e limitada por
  // `memory.maxChars`; o corte na fronteira de seção é auditado por bytes.
  const memoryState = loadMemory({
    cwd,
    env,
    ...(config.memory === undefined ? {} : { maxChars: config.memory.maxChars }),
    // Sem a tool na allowlist, o prompt não ensina uma chamada que vai negar (I-01).
    memoryWriteAllowed: config.agent.tools.includes("memory_write"),
    warn: (message) => console.warn(`warning: ${message}`),
    audit,
    run,
    agent: AGENT_NAME,
  });
  const memorySection = memoryPrompt(memoryState);
  const systemPromptBase = projectSystemPrompt(config, cwd, memorySection);
  assertProviderKind(config, model, loaded.providerFactories);
  const resolveIdentity = identityResolver(config, registry);
  /** Preço curado por identidade efetiva, a mesma fonte do ledger (D-10). */
  const priceOf = (provider: string, modelId: string): PriceConfig | undefined =>
    registry.get(`${provider}/${modelId}`)?.price;
  const quotaLimits = quotasForPreset(config);
  const teamAgentQuotas = teamQuotasForPreset(config);
  /** Budget efetivo (B1): o limite mais restritivo entre budget, quota e team. */
  const budget = config.budget === undefined ? undefined : restrictBudget(config.budget, [
    config.budget.scope === "project" ? config.team?.projectBudgetUsd : undefined,
  ]);

  // Fallback entre providers (C6, D-14) + roteamento por profile (F-31).
  // F-31c: providers preguiçosos; sem profile, o caminho é o anterior (C6 só
  // com fallback de provider declarado).
  const baseConfig = config.providers[model.provider];
  /** Agente corrente do multi-agent; os wrappers atribuem swap.* a ele. */
  const activeAgent = { name: AGENT_NAME };
  /** Conta que o agente corrente detém (A4), usada para validar o sticky. */
  const currentAccount = (): string | undefined => {
    const runKey = redactSecrets(run);
    const agentKey = redactSecrets(activeAgent.name);
    return activeLocks(ledger).find((lock) => lock.run === runKey && lock.agent_id === agentKey)?.accountRef;
  };
  /** Pré-checagem de A7: destino livre para este agente. */
  const canUseAccount = (entry: { accountRef?: string }): boolean => {
    if (entry.accountRef === undefined) return true;
    const runKey = redactSecrets(run);
    const agentKey = redactSecrets(activeAgent.name);
    return accountHasCapacity(ledger, entry.accountRef, { run: runKey, agent_id: agentKey }, spawnConcurrencyCap(config).cap);
  };
  let effectiveProvider = (baseConfig?.fallback ?? []).length > 0
    ? providerChain(config, model, env, loaded.providerFactories, audit, run, ledger, quotaLimits, undefined, approveSwap, () => activeAgent.name, priceOf, credentialGuard, acquiredLog)
    : lazyLeaf(model.provider, config, () => createGuardedProvider(
      config, model, env, loaded.providerFactories, audit, run, ledger, quotaLimits, undefined, () => activeAgent.name, credentialGuard, acquiredLog,
    ));

  const pool = config.modelPool ?? {};
  if (Object.keys(pool).length > 0) {
    const profiles: ProfileChainEntry[] = Object.entries(pool).map(([name, profile]) => {
      const providerName = profile.model.split("/")[0]!;
      const profileProvider = config.providers[providerName];
      const credentialRef = profileProvider === undefined ? undefined : providerCredentialRefFor(profileProvider);
      let chain: Provider | undefined;
      return {
        name,
        model: profile.model.slice(providerName.length + 1),
        provider: providerName,
        fallback: profile.fallback ?? [],
        ...(credentialRef === undefined ? {} : { credentialRef }),
        ...(profileProvider === undefined ? {} : { accountRef: providerAccountRefFor(providerName, profileProvider) }),
        create: () => {
          const profileModel = registry.resolveProfile(name);
          // Sticky C6 wrapper only: it retains no adapters/tokens, so each
          // logical call still recaptures the destination (PL-3).
          chain ??= providerChain(
            config, profileModel, env, loaded.providerFactories, audit, run, ledger, quotaLimits, name, approveSwap, () => activeAgent.name, priceOf, credentialGuard, acquiredLog,
          );
          return chain;
        },
      };
    });
    // Sem defaultProfile: só `req.profile` roteia; agent nomeado sem profile
    // mantém o model dele (F-31c).
    effectiveProvider = new ProfileFallbackProvider({
      base: effectiveProvider,
      profiles,
      audit,
      run,
      approveSwap,
      agentName: () => activeAgent.name,
      credentialGuard,
      currentAccount,
      canUseAccount,
      moveAccount: (entry, reason) => moveAgentLock(ledger, audit, {
        run,
        agent_id: activeAgent.name,
        provider: entry.provider,
        model: entry.model,
        ...(entry.credentialRef === undefined ? {} : { credentialRef: entry.credentialRef }),
        profile: entry.name,
        reason,
        maxConcurrent: concurrencyCap,
      }),
    });
  }

  // Completion cache (F6-4): vale para o provider base/profile e para os
  // providers por modelo do multi-agent (mesma instância de cache).
  let cache: CompletionCache | undefined;
  /** Escopo inclui a config de call: mudar effort/thinking invalida a entrada. */
  const cacheScope = (m: ModelEntry): string =>
    `${m.provider}/${m.id}|${JSON.stringify(m.call ?? null)}`;
  /** Profile resolvido decide o call aplicado, não o modelo de entrada. */
  const scopeForRequest = (req: CompletionRequest): string => {
    if (req.profile === undefined) return cacheScope(model);
    try {
      return cacheScope(registry.resolveProfile(req.profile));
    } catch {
      return cacheScope(model);
    }
  };
  const withCache = (
    provider: Provider,
    scope: string | ((req: CompletionRequest) => string),
    attribution?: { run: string; agent: string },
  ): Provider => {
    const c = cache;
    if (c === undefined) return provider;
    return cachedProvider(provider, {
      cache: c,
      scope,
      ttlHours: config.cache!.ttlHours,
      maxEntries: config.cache!.maxEntries,
      onHit: (key) => {
        audit.append({
          run: attribution?.run ?? run,
          agent: attribution?.agent ?? activeAgent.name,
          tipo: "cache.hit",
          payload: { key: key.slice(0, 16) },
        });
      },
    });
  };
  if (config.cache?.enabled === true) {
    cache = new CompletionCache(join(dirname(ledgerPath), "cache.db"));
    effectiveProvider = withCache(effectiveProvider, scopeForRequest);
  }

  // A broken reference or an unavailable credential is terminal: the task tool
  // turns any other throw into a tool result, and the model would finish the run
  // as if the delegation had worked (#1006).
  let delegatedTerminalError: Error | undefined;
  const guardDelegatedReference = (provider: Provider): Provider => ({
    complete: async (req, signal) => {
      if (delegatedTerminalError !== undefined) throw delegatedTerminalError;
      return provider.complete(req, signal);
    },
  });
  // Provider por modelo do agent (F-31d): o multi-agent troca de modelo e precisa
  // falar com o provider certo, não com o do modelo de entrada. Agents com
  // profile usam o wrapper da pool (roteia por `req.profile`).
  const modelProviders = new Map<string, Provider>();
  const providerForModel = (m: ModelEntry, profile?: string): Provider => {
    if (profile !== undefined) return effectiveProvider;
    const key = `${m.provider}/${m.id}`;
    const cached = modelProviders.get(key);
    if (cached !== undefined) return cached;
    const built = (config.providers[m.provider]?.fallback ?? []).length > 0
      ? providerChain(config, m, env, loaded.providerFactories, audit, run, ledger, quotaLimits, undefined, approveSwap, () => activeAgent.name, priceOf, credentialGuard, acquiredLog)
      : lazyLeaf(m.provider, config, () => createGuardedProvider(config, m, env, loaded.providerFactories, audit, run, ledger, quotaLimits, undefined, () => activeAgent.name, credentialGuard, acquiredLog));
    const wrapped = withCache(built, cacheScope(m));
    modelProviders.set(key, wrapped);
    return wrapped;
  };
  /**
   * Provider do agent com roteamento barato/forte (#58). Cada lado usa o
   * provider guardado do próprio modelo (quota/audit/cache no modelo certo);
   * profile já roteia pela pool e não combina com modelRouting (config).
   */
  const providerFor = (m: ModelEntry, profile?: string, routing?: ModelRouting): Provider => {
    const base = providerForModel(m, profile);
    if (routing === undefined || profile !== undefined) return guardDelegatedReference(base);
    return guardDelegatedReference(createRoutedProvider({
      routing,
      fallback: m,
      resolve: (key) => registry.require(key),
      providerFor: (target) => providerForModel(target),
    }));
  };
  /**
   * Provider escopado ao run do filho (A11): locks, fallback e move usam o
   * childRun/agent do filho, nunca as closures do run pai. Sem cache
   * compartilhado entre filhos: cada delegação monta a própria cadeia.
   */
  const providerForChild = (
    m: ModelEntry,
    profile: string | undefined,
    routing: ModelRouting | undefined,
    childRun: string,
    childAgent: string,
  ): Provider => {
    const build = (target: ModelEntry, targetProfile: string | undefined): Provider => {
      const built = (config.providers[target.provider]?.fallback ?? []).length > 0
        ? providerChain(
            config, target, env, loaded.providerFactories, audit, childRun, ledger,
            quotaLimits, targetProfile, approveSwap, () => childAgent, priceOf, credentialGuard, acquiredLog,
          )
        : lazyLeaf(target.provider, config, () => createGuardedProvider(
            config, target, env, loaded.providerFactories, audit, childRun, ledger,
            quotaLimits, targetProfile, () => childAgent, credentialGuard, acquiredLog,
          ));
      return withCache(built, cacheScope(target), { run: childRun, agent: childAgent });
    };
    const base = build(m, profile);
    if (routing === undefined || profile !== undefined) return base;
    return createRoutedProvider({
      routing,
      fallback: m,
      resolve: (key) => registry.require(key),
      providerFor: (target) => build(target, undefined),
    });
  };

  // O shell não deve ver chaves de nenhum provider configurado, mesmo inativo
  const secretEnvNames: string[] = [];
  for (const provider of Object.values(config.providers)) {
    if (isOpenAICompat(provider)) {
      if (provider.credentialRef !== undefined) secretEnvNames.push(provider.credentialRef);
    }
  }

  // Baseline antes de qualquer conexão MCP: ledger ilegível não pode deixar filho vivo.
  // Guarda o último `seq` do arquivo, não um total: o custo do run vem só das
  // entradas que ele gravou, então uma linha histórica sem preço não contamina (#476).
  const baselineSeq = ledger.lastSeq();
  // Runs deste processo (raiz + filhos `run.task.*`): custo de outro processo no
  // mesmo arquivo não é atribuído a este run (#476).
  const runIds = new Set<string>([redactSecrets(run)]);

  // MCP (C2, #56): descoberta no início; falha individual não derruba a sessão.
  const mcpServers = config.mcpServers ?? {};
  for (const server of Object.values(mcpServers)) {
    for (const name of Object.keys(server.env ?? {})) {
      // PATH/HOME/etc. do MCP não são segredo e o shell precisa deles (run_command).
      if (!SYSTEM_ENV.test(name)) secretEnvNames.push(name);
    }
    // Headers `env:NOME` também carregam segredo: fora do shell e do filho stdio.
    for (const name of headerEnvNames(server.headers)) {
      if (!SYSTEM_ENV.test(name)) secretEnvNames.push(name);
    }
  }
  // A chave do web_search (#57) nunca chega ao shell nem a filho stdio (I-03).
  secretEnvNames.push(...webSearchSecretEnvNames(config));

  // Tools: builtin + plugins (F7-1); plugin não sobrescreve builtin
  const toolsByName = new Map(TOOLS_BY_NAME);
  // web_search (#57): só existe quando `webSearch` está configurado; a chave
  // vem de variável de ambiente nomeada e nunca entra no manifesto.
  if (config.webSearch !== undefined) {
    const webSearchDeps = { config: config.webSearch, audit, env };
    toolsByName.set("web_search", createWebSearchTool(webSearchDeps));
    // search_and_read (#604): delegates to web_search/web_fetch through the
    // session executor, so the allowlist, cache/ids and audit are the same.
    toolsByName.set("search_and_read", createSearchAndReadTool({ audit }));
  }
  // web_fetch (#57): sem config; allowlist e permissão continuam valendo (I-01).
  toolsByName.set("web_fetch", createWebFetchTool({ audit }));
  // todo_write (#539): run plan in memory, per `ctx.run`. The store comes from
  // the session chat (one turn = one runTask) and is new in an isolated run; nothing on disk.
  const todoPlans = opts.todoPlans ?? new TodoPlanStore();
  toolsByName.set("todo_write", createTodoWriteTool({ audit, store: todoPlans }));
  // question (#739, Q1): schema + validation + `question` permission; the interactive asker (Q4)
  // pauses the tool until the user answers through the panel.
  toolsByName.set("question", createQuestionTool({ audit, ...(opts.questionAsk === undefined ? {} : { ask: opts.questionAsk }) }));
  // run_tests (#538): the test command comes from `run.tests.command`, never from
  // the model; without the section the tool returns tests_not_configured instead of guessing.
  const runTestsConfig = config.run?.tests;
  toolsByName.set("run_tests", createRunTestsTool({
    audit,
    ...(runTestsConfig === undefined ? {} : { config: runTestsConfig }),
  }));
  // memory_write (#532): única porta de escrita da memória; `edit` no gate e
  // alvo derivado do scope (nenhum path vem do modelo).
  toolsByName.set("memory_write", createMemoryWriteTool({ audit, env }));
  // #552: teto de spawns por run vem de spawn.maxActive (clamp em DEFAULT_MAX_SPAWNS_PER_RUN).
  const spawns = new SpawnRegistry({ limit: spawnLimitFromConfig(config) });
  const concurrencyCap = spawnConcurrencyCap(config).cap;
  // Preenchidos depois de resolver a allowlist/modo; a closure da task lê no call.
  let childTools: readonly Tool[] = [];
  let taskPermissionMode: PermissionMode = "ask";
  let childBus: AgentMessageBus | undefined;
  // #602: live child handles for this run only; the resume door reads them.
  const childResumes = new ChildSessionRegistry();
  // S-09: candidatos dependem do config/ledger/registry deste run.
  toolsByName.set("list_model_candidates", createListModelCandidatesTool(() => ({
    config,
    registry,
    ledger,
    ...(quotaLimits === undefined ? {} : { quotaLimits }),
    ...(budget === undefined ? {} : { budget: effectiveBudget(budget, ledger, run) }),
  })));
  /** Same dependencies feed the tool door and the declarative door (#602). */
  const spawnDeps: SpawnToolDeps = {
    config,
    registry,
    ledger,
    audit,
    cwd,
    spawns,
    enabled: multiAgentRun,
    ...(quotaLimits === undefined ? {} : { quotaLimits }),
    ...(budget === undefined ? {} : { budget: () => effectiveBudget(budget, ledger, run) }),
  };
  toolsByName.set("spawn_agent", createSpawnAgentTool(spawnDeps));
  // #602: the only door to the opt-in child-to-child bus; deny by default (I-01).
  toolsByName.set("agent_message", createAgentMessageTool({ bus: () => childBus }));
  // Task 10 (#805, spec §3/§5): children never inherit `subagent` (no
  // grandchild; the catalog's trusted set is BUILTIN-only), so it is stripped
  // from every child-derived allowlist.
  const childAllowBase = config.agent.tools.filter((name) => name !== "subagent");
  // The scope snapshot captured at create time from this run's effective
  // values (spec §3): shared by the `subagent` tool (#773) and the legacy
  // `task` runtime adapter (#836).
  const parentExecutionSnapshot = () => captureParentExecutionSnapshot({
    run: redactSecrets(run),
    agent: AGENT_NAME,
    cwd,
    model: `${model.provider}/${model.id}`,
    ...(baseProfile === undefined ? {} : { profile: baseProfile }),
    allow: childAllowBase,
    ceiling: childAllowBase,
    permission: "full",
    permissionMode,
    maxSteps: config.agent.maxSteps,
    maxTurns: config.run?.maxTurns ?? 500,
    maxRoundsPerTurn: sessionMaxRounds,
    approvalTimeoutMs: config.permissions.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS,
    outputLimitTokens: effectiveOutputCap(config.outputLimit, model.context),
    ...(budget === undefined ? {} : { budget: { limitUsd: budget.limitUsd, ...(budget.hardCeilingUsd === undefined ? {} : { hardCeilingUsd: budget.hardCeilingUsd }) } }),
    protectedPaths: [ledgerPath, auditPath],
    secretEnvNames,
    allowCritical: opts.allowCritical ?? [],
    allowSensitive: opts.allowSensitive ?? [],
    paths: { ledger: config.paths.ledger, audit: config.paths.audit },
    shell: {
      mode: runCommandMode === "disabled" ? "off" : "host",
      sandbox: config.tools?.run_command?.sandbox ?? "auto",
      rules: config.shell?.rules ?? [],
      approvals: config.shell?.approvals ?? [],
      ...(config.shell?.externalDirectory === undefined ? {} : { externalDirectory: config.shell.externalDirectory }),
    },
  });
  // The `subagent` tool is registered only with a live parent epoch handle from
  // the chat session (#773).
  if (opts.subagents !== undefined) {
    toolsByName.set("subagent", createSubagentTool({ runtime: opts.subagents, snapshot: parentExecutionSnapshot }));
  }
  const inventoryForAgent = (agent: string): ReferenceInventory => inventoryReferences({
    ...effective.references.sources,
    selection: { ...effective.references.sources.selection, selectedAgent: agent },
  });
  const assertAgentReferences = (agent: string): ReferenceInventory => {
    const inventory = inventoryForAgent(agent);
    assertExecutableReferences(inventory);
    return inventory;
  };
  const resolveAgentTarget = (agent: string) => {
    try {
      const inventory = assertAgentReferences(agent);
      const target = registry.requireAgent(agent);
      const targetModel = registry.resolveModel(target);
      assertCredentialAvailable(effective, config, targetModel, env, target.profile, inventory);
      return { target, targetModel };
    } catch (error) {
      if (error instanceof BrokenReferenceError || (error instanceof ProviderError && error.errClass === "auth")) {
        delegatedTerminalError = error;
      }
      throw error;
    }
  };
  // C4 (#58): delegação síncrona e isolada; o filho não herda mensagens do pai.
  const taskDeps: TaskToolDeps = {
    audit,
    knownAgents: () => registry.listAgentNames(),
    parallel: config.spawn?.parallel === true,
    maxActive: config.maxActive ?? 2,
    maxPerAccount: concurrencyCap,
    activeAccounts: () => activeByAccount(ledger),
    activeCount: () => activeLocks(ledger).filter((lock) => lock.run === redactSecrets(run)).length,
    accountOf: (agent) => {
      const { targetModel } = resolveAgentTarget(agent);
      const provider = config.providers[targetModel.provider];
      return provider === undefined
        ? `provider:${targetModel.provider}`
        : providerAccountRefFor(targetModel.provider, provider);
    },
    delegate: async ({ agent, prompt, fromAgent, step, maxSteps, signal, bus, callerAllow, callerPermission }) => {
      const { target, targetModel } = resolveAgentTarget(agent);
      // A11: sem spawn.parallel o filho compartilha a conta já travada pelo
      // chamador; com a flag, o filho de outra conta adquire a sua (ADR-0037).
      const parentAccount = currentAccount() ?? providerAccountRefFor(model.provider, config.providers[model.provider]!);
      const targetProvider = config.providers[targetModel.provider];
      const parallel = config.spawn?.parallel === true;
      if (targetProvider === undefined) {
        throw new Error(`task: provider "${targetModel.provider}" of agent "${agent}" is not configured`);
      }
      const sameAccount = providerAccountRefFor(targetModel.provider, targetProvider) === parentAccount;
      if (!sameAccount && !parallel) {
        throw new Error(`task: agent "${agent}" uses another account; delegation across accounts requires spawn.parallel`);
      }
      const parentAllow = new Set(callerAllow ?? childAllowBase);
      // Teto = allowlist efetiva do chamador, sem recursão de task nem neto via
      // spawn_agent em filho de task (ADR-0008 A5/A11; #805: sem `subagent`).
      const allow = (target.tools ?? childAllowBase)
        .filter((name) => parentAllow.has(name) && name !== "task" && name !== "spawn_agent" && name !== "subagent");
      const executor = new ToolExecutor({
        tools: childTools,
        allow,
        ceiling: allow,
        audit,
        permissionMode: taskPermissionMode,
        permission: mostRestrictive(callerPermission ?? "full", target.permission ?? "full"),
        ...(config.permissions.approvalTimeoutMs === undefined
          ? {}
          : { approvalTimeoutMs: config.permissions.approvalTimeoutMs }),
        ...(opts.approveTool === undefined ? {} : { approveTool: opts.approveTool }),
      });
      // Run própria para o filho: não sobrescreve o estado do run pai no ledger.
      const childRun = `${run}.task.${randomUUID()}`;
      runIds.add(redactSecrets(childRun));
      // #602: only a direct child whose scope fits the root joins the bus.
      if (bus === true && allow.includes("agent_message")) {
        const names = registry.listAgentNames().filter((name) => name !== fromAgent);
        childBus ??= new AgentMessageBus({
          run, parentAgent: fromAgent, rootScope: callerAllow ?? childAllowBase, audit, roster: names,
          eligible: names.filter((name) => (registry.requireAgent(name).tools ?? childAllowBase).includes("agent_message")),
        });
        childBus.register({ agent, execution: childRun, depth: 1, scope: allow });
      }
      const targetIdentity = providerIdentity(config, targetModel.provider);
      const childProvider = sameAccount
        ? providerFor(targetModel, target.profile, target.modelRouting)
        : providerForChild(targetModel, target.profile, target.modelRouting, childRun, agent);
      /** #602: the brief never carries the free prompt or the parent transcript (I-03). */
      const childBrief = (over: Partial<ChildBrief> = {}): ChildBrief => ({
        objective: `child ${agent} · task #${shortTaskHash(prompt)}`,
        outputFormat: "final text summary",
        constraints: [...allow],
        whatWasTried: [],
        boundaries: ["scope: parent allowlist", "no parent transcript", "no grandchild"],
        ...over,
      });
      // The child's own session wiring; a resume reopens exactly these options.
      const childOptions = {
        run: childRun,
        agent,
        ...(targetIdentity.credentialRef === undefined ? {} : { credentialRef: targetIdentity.credentialRef }),
        quotaDomain: targetIdentity.quotaDomain,
        cwd,
        provider: childProvider,
        model: targetModel,
        executor,
        ledger,
        audit,
        maxSteps: Math.min(target.maxSteps ?? config.agent.maxSteps, maxSteps ?? config.agent.maxSteps),
        ...(target.systemPrompt === undefined && systemPromptBase === undefined
          ? {}
          : { systemPrompt: target.systemPrompt ?? systemPromptBase }),
        env,
        protectedPaths: [ledgerPath, auditPath],
        secretEnvNames,
        // ADR-0037: every child records its own execution, so `astro locks` and
        // fan-out see the real count even when the account is shared.
        inheritAgentLock: false,
        maxConcurrent: concurrencyCap,
        taskHash: shortTaskHash(prompt),
        // L5/L6 (#135): o filho da task segue config.run e o decider do pai; o run do filho é codificado no path.
        ...(config.run?.checkpointAt === undefined
          ? {}
          : {
              checkpointAt: config.run.checkpointAt,
              noProgressSegments: config.run.noProgressSegments,
              ...(config.run.judge === "off" ? {} : { judge: config.run.judge }),
            }),
        ...(opts.onNoProgress === undefined ? {} : { onNoProgress: opts.onNoProgress }),
        ...(config.effort === undefined ? {} : { effort: config.effort }),
        ...(opts.allowCritical === undefined && opts.allowSensitive === undefined ? {} : { allowCritical: opts.allowCritical, allowSensitive: opts.allowSensitive }),
        ...(quotaLimits === undefined ? {} : { quotaLimits }),
        ...(budget === undefined ? {} : { budget }),
        ...(budget === undefined ? {} : { budgetReserve: (m: ModelEntry, profile?: string) => reserveForCall(config, registry, m, profile) }),
        ...(resolveIdentity === undefined ? {} : { resolveIdentity }),
        ...(target.profile === undefined ? {} : { agentProfile: target.profile }),
      };
      const executeChild = (childPrompt: string, history?: readonly ChatMessage[], childSignal: AbortSignal | undefined = signal) =>
        runSession({
          ...childOptions,
          ...(childSignal === undefined ? {} : { signal: childSignal }),
          // L2 reopens the child session in memory; it is never persisted.
          ...(history === undefined ? {} : { history: [...history] }),
        }, childPrompt);
      /** The only handle `task.resume` can reopen; it keeps the child's own scope (I-01/I-02). */
      const handle: ChildSessionHandle = {
        session: childRun, parentRun: run, parentAgent: fromAgent, childAgent: agent,
        brief: childBrief(),
        run: (childPrompt, options) => executeChild(childPrompt, options?.history, options?.signal ?? signal),
      };
      childResumes.register(handle);
      const result = await executeChild(prompt).catch((error) => {
        // ADR-0036: only an exceptional child writes an artifact, at the
        // compact level, never the parent transcript.
        const reason = error instanceof Error ? error.name : "child_failed";
        const used = ledger.readAll().filter((entry) => entry.run === redactSecrets(childRun));
        const bounds = ledger.seqBoundsOfRun(childRun);
        const brief = childBrief({ whatWasTried: [`child steps: ${used.length}`, `error: ${reason}`] });
        try {
          const artifact = buildChildHandoffArtifact({
            run: childRun,
            from: fromAgent,
            to: agent,
            sourceStep: step ?? 1,
            budgetSpent: {
              tokens: used.reduce((sum, entry) => sum + entry.tokensIn + entry.tokensOut, 0),
              usd: used.reduce((sum, entry) => sum + (entry.costUsd ?? 0), 0),
            },
            brief,
            ...(target.profile === undefined ? {} : { toProfile: target.profile }),
            ...(bounds === undefined ? {} : { sourceRefs: { ledger_id: ledger.id(), seq_start: bounds.start, seq_end: bounds.end } }),
          });
          const entry = ledger.recordHandoff("handoff.created", childRun, artifact, { agent: fromAgent });
          audit.append({ run: childRun, agent: fromAgent, tipo: "handoff.created", payload: { handoff_id: entry.handoff_id, artifact: entry.artifact } });
          // L3 fallback: scope, brief and journal stay; the live session is gone.
          handle.brief = brief;
          handle.artifact = entry.artifact;
          handle.journal = { steps: used.length, tokens: used.reduce((sum, entry) => sum + entry.tokensIn + entry.tokensOut, 0) };
        } catch {
          // Best effort: a ledger failure never masks the child's real error.
        }
        if (error instanceof PermissionPendingError || error instanceof NoProgressError) throw error;
        // The failure names the child run, so a resume can rebuild it (L3).
        throw new ChildDelegationError(childRun, error instanceof Error ? error.message : String(error));
      });
      handle.history = [...result.messages, { role: "assistant", content: result.final }];
      return { output: result.final, sessionId: childRun };
    },
    resume: async ({ sessionId, instruction, level, fromAgent, run: callerRun, signal, callerAllow, callerPermission, maxSteps, step }) => {
      let handle: ChildSessionHandle | undefined;
      try {
        const session = sessionId.trim();
        // Gate the ledger scan by this run's child prefix: bounded without a
        // magic length cap, so a long run id still rebuilds.
        const scoped = session.startsWith(`${callerRun}.task.`);
        if (!scoped && session.includes(".task.")) {
          return { status: "error", error: "resume_forbidden", message: "only the agent that delegated this child may resume it" };
        }
        const artifact = scoped && childResumes.get(session) === undefined
          ? ledger.readHandoffs().filter((entry) => entry.kind === "handoff.created" && entry.artifact.run === session).at(-1)?.artifact
          : undefined;
        const used = artifact === undefined ? [] : ledger.readAll().filter((entry) => entry.run === redactSecrets(session));
        const resolved = resolveChildResume(childResumes, {
          sessionId: session, instruction,
          ...(level === undefined ? {} : { requested: level }),
          caller: { run: callerRun, agent: fromAgent },
          ...(artifact === undefined ? {} : {
            artifact,
            journal: { steps: used.length, tokens: used.reduce((sum, entry) => sum + entry.tokensIn + entry.tokensOut, 0) },
          }),
        });
        handle = resolved.handle;
        if (handle !== undefined) {
          const resumed = await handle.run(resolved.prompt, {
            ...(resolved.history === undefined ? {} : { history: resolved.history }),
            ...(signal === undefined ? {} : { signal }),
          });
          // L2 keeps the reopened session in memory; nothing is persisted.
          handle.history = [...resumed.messages, { role: "assistant", content: resumed.final }];
          return {
            status: "ok", output: resumed.final, sessionId: handle.session, level: resolved.plan.level,
            source: resolved.plan.source, restored: resolved.plan.restored, truncated: resolved.truncated,
          };
        }
        // L3 rebuild without the live handle: delegate the artifact's agent
        // again under this caller's ceiling (I-01/I-02), never the config root.
        if (resolved.agent === undefined) throw new ChildResumeError("session_missing", "no child run to rebuild");
        const rebuilt = await taskDeps.delegate({
          agent: resolved.agent, prompt: resolved.prompt, fromAgent,
          ...(callerAllow === undefined ? {} : { callerAllow }),
          ...(callerPermission === undefined ? {} : { callerPermission }),
          ...(maxSteps === undefined ? {} : { maxSteps }),
          ...(step === undefined ? {} : { step }),
          ...(signal === undefined ? {} : { signal }),
        });
        return {
          status: "ok", output: typeof rebuilt === "string" ? rebuilt : rebuilt.output,
          sessionId: typeof rebuilt === "string" ? session : rebuilt.sessionId ?? session,
          level: resolved.plan.level, source: resolved.plan.source,
          restored: resolved.plan.restored, truncated: resolved.truncated,
        };
      } catch (error) {
        if (error instanceof PermissionPendingError || error instanceof NoProgressError) throw error;
        if (error instanceof ChildResumeError) return { status: "error", error: error.code, message: error.message };
        // Only a cancelled session is gone; a retryable provider class keeps
        // the history so the next default resume is still L2 (ADR-0036).
        if (handle !== undefined && isAbortError(error, signal)) handle.history = undefined;
        return {
          status: "error", error: "resume_failed",
          message: redactSecrets(error instanceof Error ? error.message : String(error)),
        };
      }
    },
  };
  // Task 11 (#680, #836, spec §4/§5): with a live parent epoch handle the
  // legacy `task` delegate runs through the composed subagent runtime — one
  // foreground create per delegation, preclaimed local delivery (zero
  // automatic wakes) and the legacy `<run>.task.<uuid>` session ids. Without
  // a handle the inline delegate above stays (deny-by-default, I-01). The
  // `resume` dep is intentionally not wired.
  if (opts.subagents !== undefined) {
    const taskAdapter = createTaskRuntimeAdapter(opts.subagents);
    taskDeps.delegate = (input) => taskAdapter.delegate({
      ...input,
      run: input.run ?? run,
      cwd: input.cwd ?? cwd,
      ...(input.snapshot === undefined ? { snapshot: parentExecutionSnapshot() } : {}),
    });
  }
  toolsByName.set("task", createTaskTool(taskDeps));
  for (const tool of loaded.tools) {
    if (!toolsByName.has(tool.manifest.name)) toolsByName.set(tool.manifest.name, tool);
  }
  let mcpRegistry: MCPRegistry | undefined;
  if (Object.keys(mcpServers).length > 0) {
    mcpRegistry = new MCPRegistry({ servers: mcpServers, env });
    await mcpRegistry.connectAll();
    const warn = (message: string) => console.warn(`mcp: ${message}`);
    for (const tool of mcpTools({ registry: mcpRegistry, servers: mcpServers, audit, reserved: toolsByName.keys(), warn })) {
      toolsByName.set(tool.manifest.name, tool);
    }
  }
  // Task 10 (#805): without a live parent epoch the `subagent` tool is not
  // registered, so the name is filtered from the requested allowlist —
  // resolveTools never throws and deny-by-default (I-01) keeps plain `runTask`
  // unchanged.
  const requestedAgentTools = opts.subagents === undefined ? childAllowBase : config.agent.tools;
  let baseTools: Tool[];
  try {
    baseTools = resolveTools(requestedAgentTools, toolsByName, (message) => console.warn(`mcp: ${message}`));
  } catch (error) {
    mcpRegistry?.close();
    throw error;
  }
  childTools = baseTools;
  // Precedência: opção explícita (CLI/env do chat/tui) > config > ask (D-24).
  const permissionMode = resolvePermissionMode(
    opts.permissionMode ?? process.env.ASTRO_PERMISSION_MODE,
    config.permissions.mode,
  );
  taskPermissionMode = permissionMode;
  // #474/#714: the host follows the resolved mode; in `bypass` the gate is a
  // free pass (no env confirmation). `sandbox: true` still keeps the Docker path.
  configureRunCommand({
    mode: runCommandMode,
    ...(config.shell?.default === undefined ? {} : { shellDefault: config.shell.default }),
    ...(config.shell?.rules === undefined ? {} : { rules: config.shell.rules }),
    ...(config.shell?.approvals === undefined ? {} : { approvals: config.shell.approvals }),
    configPath: opts.runtime === undefined ? opts.configPath : opts.approvalConfigPath,
    ...(config.shell?.externalDirectory === undefined ? {} : { externalDirectory: config.shell.externalDirectory }),
  });
  // `bypass` is dangerous: warn once and leave the activation in the sanitized audit (I-04, #268).
  audit.append({ run, agent: AGENT_NAME, tipo: "mode.changed", payload: { mode: permissionMode } });
  if (permissionMode === "bypass") {
    console.warn(
      "warning: permission mode bypass — every command runs on the host with your authority and no per-command review; " +
      "writes to .astro/protectedPaths, redaction and cwd confinement still apply",
    );
  }

  const baseExecutor = new ToolExecutor({
    tools: baseTools,
    allow: config.agent.tools,
    audit,
    permissionMode,
    ...(config.permissions.approvalTimeoutMs === undefined
      ? {}
      : { approvalTimeoutMs: config.permissions.approvalTimeoutMs }),
    ...(opts.approveTool === undefined ? {} : { approveTool: opts.approveTool }),
  });

  const startedAt = Date.now();
  // Tracing OTLP (F6-2): habilitado por OTEL_EXPORTER_OTLP_ENDPOINT
  const tracer = tracerFromEnv(env);
  // Cancellation (F-06): o caller fornece o sinal; sem sinal, o run não é cancelável
  const signal = opts.signal;

  let result: { final: string; steps: number; agentsUsed?: string[]; servedModels: string[]; messages?: ChatMessage[]; appended?: ChatMessage[] };
  try {
    // Skills (C1c): /<nome> vira o prompt da skill; tools da skill ⊆ allowlist (I-01); falha fecha o run
    const task = resolveTaskSkill(opts.task, { cwd, allow: childAllowBase, audit, run, agent: AGENT_NAME,
      env: opts.env,
      ...(opts.skillsUserRoot === undefined ? {} : { userRoot: opts.skillsUserRoot }),
      ...(opts.skillsProjectRoot === undefined ? {} : { projectRoot: opts.skillsProjectRoot }) });
    // Se há agents configurados, usa multi-agent session (chat/histórico e
    // override de modelo são single-agent)
    if (multiAgentRun) {
      const entryAgent = resumed?.agent.agent_id ?? config.agent.entryAgent ?? "planner";
      const entryAgentEntry = registry.getAgent(entryAgent);
      // #602: at most one declared rule per turn, fired once after the entry
      // agent holds its slot, through the same engine as `spawn_agent`.
      let declarativeFired = false;
      const declarativeSpawn = (): void => {
        if (declarativeFired) return;
        declarativeFired = true;
        if (entryAgentEntry === undefined) return;
        // The first generation call uses `strongModel` when routing is declared
        // (model-routing.ts); matching must see that model, not the base one.
        const routedKey = entryAgentEntry.modelRouting?.strongModel;
        const entryModel = routedKey === undefined
          ? registry.resolveModel(entryAgentEntry)
          : registry.require(routedKey);
        const matched = matchDeclaredAgent(config.agents, {
          provider: entryModel.provider,
          model: `${entryModel.provider}/${entryModel.id}`,
          tags: entryModel.tags,
        });
        if (matched === undefined) return;
        const targetModel = registry.resolveModel(matched.agent);
        const candidate: ModelCandidate = {
          model: `${targetModel.provider}/${targetModel.id}`,
          ...(matched.agent.profile === undefined ? {} : { profile: matched.agent.profile }),
          tags: targetModel.tags,
          efficiency: targetModel.efficiency ?? 0,
          estimated_cost_max_usd: null,
        };
        const parentCeiling = entryAgentEntry.maxSteps ?? sessionMaxRounds;
        const rounds = Math.min(matched.agent.maxSteps ?? config.agent.maxSteps, parentCeiling);
        try {
          spawnDeclaredChild(spawnDeps, {
            run,
            agent: entryAgent,
            // #805: use the stripped base — an inherited `subagent` is never re-passed as parent scope.
            allow: (entryAgentEntry.tools ?? childAllowBase).filter((name) => name !== "subagent"),
            maxSteps: parentCeiling,
          }, {
            agent: matched.name,
            model: candidate,
            tools: (matched.agent.tools ?? childAllowBase).filter((name) => name !== "subagent"),
            maxRounds: rounds,
            instructions: matched.agent.systemPrompt ?? "",
            ...(matched.agent.permission === undefined ? {} : { permission: matched.agent.permission }),
          });
        } catch (error) {
          if (!(error instanceof SpawnLimitError || error instanceof SpawnConcurrencyError || error instanceof SpawnRefusedError || error instanceof AccountLockedError)) throw error;
          // A rule that cannot be granted is skipped, never a failed turn; the
          // cut is audited with the same event name and no child is created.
          const cap = spawnConcurrencyCap(config);
          audit.append({
            run, agent: entryAgent, tipo: "agent.spawn",
            payload: {
              parent_agent_id: entryAgent,
              model: candidate.model,
              ...(candidate.profile === undefined ? {} : { profile: candidate.profile }),
              need: "declared", requested: 1, granted: 0, cap: cap.cap,
              source: cap.source, door: "rule", rule: matched.name,
              reason: `rule:${matched.name}`, truncated: true, cut: redactSecrets(error.message),
              limits: { rounds, turns: 1 },
            },
          });
        }
      };
      const multiOpts: MultiAgentSessionOptions = {
        run,
        credentialRef,
        quotaDomain,
        cwd,
        identityFor,
        provider: effectiveProvider,
        providerFor,
        approveSwap,
        activeAgent,
        registry,
        baseModel: model,
        baseExecutor,
        ledger,
        audit,
        baseMaxSteps: sessionMaxRounds,
        maxConcurrent: concurrencyCap,
        baseSystemPrompt: systemPromptBase,
        ...(memorySection === undefined ? {} : { memorySection }),
        entryAgent,
        declarativeSpawn,
        taskHash: shortTaskHash(opts.task),
        ...(config.run?.checkpointAt === undefined
          ? {}
          : { checkpointAt: config.run.checkpointAt, noProgressSegments: config.run.noProgressSegments }),
        ...(opts.onNoProgress === undefined ? {} : { onNoProgress: opts.onNoProgress }),
        ...(config.effort === undefined ? {} : { effort: config.effort }),
        ...(tracer === undefined ? {} : { tracer }),
        ...(opts.onToken === undefined ? {} : { onToken: opts.onToken }),
        ...(opts.onTurnEvent === undefined ? {} : { onTurnEvent: opts.onTurnEvent }),
        ...(opts.turnId === undefined ? {} : { turnId: opts.turnId }),
        resolveIdentity,
        servedCatalog,
        ...(budget === undefined ? {} : { budget }),
        ...(budget === undefined ? {} : { budgetReserve: (m: ModelEntry, profile?: string) => reserveForCall(config, registry, m, profile) }),
        ...(opts.onBudgetExceeded === undefined ? {} : { budgetDecide: opts.onBudgetExceeded }),
        ...(config.team === undefined
          ? {}
          : {
              teamLimits: {
                ...(config.team.projectBudgetUsd === undefined
                  ? {}
                  : { projectBudgetUsd: config.team.projectBudgetUsd }),
                ...(config.team.sessionBudgetUsd === undefined
                  ? {}
                  : { sessionBudgetUsd: config.team.sessionBudgetUsd }),
                ...(config.team.weekBudgetUsd === undefined
                  ? {}
                  : { weekBudgetUsd: config.team.weekBudgetUsd }),
                ...(config.team.agentQuotas === undefined
                  ? {}
                  : teamAgentQuotas === undefined ? {} : { agentQuotas: teamAgentQuotas }),
              },
            }),
        env,
        protectedPaths: [ledgerPath, auditPath],
        secretEnvNames,
        ...(opts.allowCritical === undefined && opts.allowSensitive === undefined ? {} : { allowCritical: opts.allowCritical, allowSensitive: opts.allowSensitive }),
        // Handoff (F-24): timeout do ack; default 30000ms (D-15)
        ...(config.handoff === undefined ? {} : { ackTimeoutMs: config.handoff.ackTimeoutMs }),
        signal,
        ...(opts.call === undefined ? {} : { call: opts.call }),
        ...(config.outputLimit === undefined ? {} : { outputLimit: config.outputLimit }),
        ...(config.compaction === undefined ? {} : { compaction: config.compaction }),
        spawns,
        ...(opts.subagents === undefined ? {} : { subagents: opts.subagents }),
      };
      // L4 (#450): o juiz é estágio do runSession single-agent; no multi-agent não há
      // completion única para julgar — audita a lacuna em vez de ignorar em silêncio.
      if (config.run?.judge !== undefined && config.run.judge !== "off") {
        audit.append({ run, agent: activeAgent.name, tipo: "judge.skipped", payload: { reason: "unsupported" } });
      }
      result = await runMultiAgentSession(multiOpts, task);
    } else {
      result = await runSession(
        {
          run,
          agent: AGENT_NAME,
          credentialRef,
          quotaDomain,
          cwd,
          // #1011: the chat/run --model path gets the same terminal guard as
          // providerFor, so a failed delegation preflight cannot turn into a
          // tool result that lets the turn continue.
          provider: guardDelegatedReference(effectiveProvider),
          model,
          executor: baseExecutor,
          ledger,
          audit,
          maxSteps: sessionMaxRounds,
          maxConcurrent: concurrencyCap,
          taskHash: shortTaskHash(opts.task),
          ...(config.run?.checkpointAt === undefined
            ? {}
            : {
                checkpointAt: config.run.checkpointAt,
                noProgressSegments: config.run.noProgressSegments,
                ...(config.run.judge === "off" ? {} : { judge: config.run.judge }),
              }),
          ...(opts.onNoProgress === undefined ? {} : { onNoProgress: opts.onNoProgress }),
          ...(config.effort === undefined ? {} : { effort: config.effort }),
          ...(opts.history === undefined ? {} : { history: opts.history }),
          ...(opts.attachments === undefined ? {} : { attachments: opts.attachments }),
          ...(opts.images === undefined ? {} : { images: opts.images }),
          ...(opts.onToken === undefined ? {} : { onToken: opts.onToken }),
          ...(opts.onTurnEvent === undefined ? {} : { onTurnEvent: opts.onTurnEvent }),
          ...(opts.turnId === undefined ? {} : { turnId: opts.turnId }),
          ...(baseProfile === undefined ? {} : { agentProfile: baseProfile }),
          ...(systemPromptBase === undefined ? {} : { systemPrompt: systemPromptBase }),
          ...(tracer === undefined ? {} : { tracer }),
          resolveIdentity,
          servedCatalog,
          ...(budget === undefined ? {} : { budget }),
          ...(budget === undefined ? {} : { budgetReserve: (m: ModelEntry, profile?: string) => reserveForCall(config, registry, m, profile) }),
          ...(opts.onBudgetExceeded === undefined ? {} : { budgetDecide: opts.onBudgetExceeded }),
          ...(config.team === undefined
            ? {}
            : {
                teamLimits: {
                  ...(config.team.projectBudgetUsd === undefined
                    ? {}
                    : { projectBudgetUsd: config.team.projectBudgetUsd }),
                  ...(config.team.agentQuotas === undefined
                    ? {}
                    : teamAgentQuotas === undefined ? {} : { agentQuotas: teamAgentQuotas }),
                },
              }),
          env,
          protectedPaths: [ledgerPath, auditPath],
          secretEnvNames,
          ...(opts.allowCritical === undefined && opts.allowSensitive === undefined ? {} : { allowCritical: opts.allowCritical, allowSensitive: opts.allowSensitive }),
          signal,
          ...(opts.call === undefined ? {} : { call: opts.call }),
          ...(config.outputLimit === undefined ? {} : { outputLimit: config.outputLimit }),
        ...(config.compaction === undefined ? {} : { compaction: config.compaction }),
        // Dedicated summary model (CMP-13): resolve it through the registry and
        // build the provider of the chosen model, not the active model's.
        resolveModel: (ref) => registry.get(ref),
        providerFor: (m) => guardDelegatedReference(providerForModel(m)),
        },
        task,
      );
    }
  } catch (error) {
    // #859: `suppressRunEvents` means the session owns the run lifecycle events;
    // gating `run.stopped` here keeps `run.completed`/`run.cancelled` the single
    // terminal event instead of pairing a cancelled turn with two outcomes.
    const appendStopped = (agent: string, payload: Record<string, unknown>): void => {
      if (opts.suppressRunEvents !== true) audit.append({ run, agent, tipo: "run.stopped", payload });
    };
    if (error instanceof MaxRoundsError) {
      appendStopped(AGENT_NAME, { reason: "max_rounds" });
      // #473: the message names the limit that fired, the value and the setting.
      // Multi-agent: the named agent ceiling (`agents.<name>.maxSteps`) comes in the error.
      throw new MaxRoundsError(error.limit, error.rounds, error.agentName, error.budgetCut, maxRoundsMessage(config, error));
    }

    // Cancelamento explícito (F-06): o estado interrupted já foi gravado pela sessão
    if (isAbortError(error, opts.signal)) {
      appendStopped(AGENT_NAME, { reason: "cancelled" });
      throw new Error("run cancelled by the user", { cause: error });
    }

    // Troca não aprovada (F-19): o estado interrupted já foi gravado pela sessão
    if (error instanceof BudgetExceededError) {
      appendStopped(activeAgent.name, { reason: "budget_exceeded", budget: error.reason });
      throw new Error(`budget exhausted (${error.reason})${error.raiseReason === undefined ? "" : ` — ${raiseDeniedLabel(error.raiseReason)}`}; run stopped at a safe point`, { cause: error });
    }
    if (error instanceof SwapDeniedError) {
      appendStopped(error.request.agent ?? activeAgent.name, { reason: "swap_denied", from: error.request.from, to: error.request.to });
      throw new Error(`swap not approved (${error.decision}); run stopped at a safe point`, { cause: error });
    }

    // #909: the session already audited `run.stopped {reason: "empty_completion"}`;
    // one terminal event per run (#859), so the classified error goes up unchanged.
    if (error instanceof EmptyCompletionError) throw error;

    // Falha terminal: auditar reason e classe do erro (I-04), sem segredo (I-03)
    appendStopped(AGENT_NAME, {
      reason: "error",
      error: error instanceof Error ? error.name : "UnknownError",
      ...(error instanceof ProviderError ? { errorClass: error.errClass } : {}),
    });
    throw error;
  } finally {
    mcpRegistry?.close(); // no orphan process/client at the end of the run
  }

  // #476: custo do run sai só das entradas deste processo. Preço desconhecido em
  // uma delas vira n/d; FREE sem preço curado grava 0 e o run reporta 0.
  const runEntries = ledger.readAll().filter(
    (entry) => typeof entry.seq === "number" && entry.seq > baselineSeq && runIds.has(entry.run),
  );
  const tokensIn = runEntries.reduce((sum, entry) => sum + entry.tokensIn, 0);
  const tokensOut = runEntries.reduce((sum, entry) => sum + entry.tokensOut, 0);
  const costUsd = runEntries.some((entry) => typeof entry.costUsd !== "number")
    ? null
    : runEntries.reduce((sum, entry) => sum + (entry.costUsd ?? 0), 0);

  if (opts.suppressRunEvents !== true) audit.append({
    run,
    agent: AGENT_NAME,
    tipo: "run.completed",
    payload: { steps: result.steps, tokensIn, tokensOut, costUsd, agentsUsed: result.agentsUsed },
  });

  // Telemetria opt-in (F5-5): métricas anônimas; falha nunca derruba o run
  if (config.telemetry !== undefined) {
    await sendTelemetry(config.telemetry, {
      runId: run,
      model: `${baseModel.provider}/${baseModel.id}`,
      tokensIn,
      tokensOut,
      latencyMs: Date.now() - startedAt,
      steps: result.steps,
      costUsd,
    });
  }

  return {
    runId: run,
    final: result.final,
    model: `${baseModel.provider}/${baseModel.id}`,
    servedModels: result.servedModels,
    steps: result.steps,
    tokensIn,
    tokensOut,
    costUsd,
    ledgerPath,
    auditPath,
    agentsUsed: result.agentsUsed,
    ...(resumed === undefined ? {} : { resumedFrom: resumed.agent.agent_id }),
    ...(budget === undefined ? {} : { budget: budgetStatus(effectiveBudget(budget, ledger, run), ledger) }),
    ...(result.messages === undefined ? {} : { messages: result.messages }),
    ...(result.appended === undefined ? {} : { appended: result.appended }),
  };
}
