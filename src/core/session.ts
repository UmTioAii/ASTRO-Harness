import type { Auditor } from "../audit";
import { isAbortError, throwIfAborted } from "../abort";
import type { AttachmentMeta } from "../attachments/model";
import { SwapDeniedError, type SwapApprover, type SwapRequest } from "../approval";
import { CallJournal } from "../call-id";
import { hashToolCalls, type HandoffEventKind, type Ledger } from "../ledger";
import { buildHandoffArtifact, HandoffError, handoffId, sanitizeHandoffArtifact, taskHash, type HandoffArtifactV1, type HandoffDraft } from "../handoff/types";
import { ackHandoff, firstHandoffRefusal, scanHandoffs, readSourceRefs, type HandoffStatus } from "../handoff/lifecycle";
import { verifyHandoffIdentity } from "../handoff/verifier";
import { compactDraft, digestArtifacts } from "../handoff/compact";
import { DEFAULT_ACK_TIMEOUT_MS } from "./config";
import type { BudgetConfig, PriceConfig } from "./config";
import { budgetStatus, budgetWarningPayload, enforceBudget, BudgetExceededError, type BudgetDecider } from "../budget";
import type { ChatMessage, CompletionResponse, ImagePart, Provider } from "../providers/types";
import { VisionUnsupportedError } from "../providers/types";
import type { ModelEntry } from "./registry";
import { ToolExecutor } from "../tools/executor";
import type { ApprovalScope, ToolContext } from "../tools/types";
import type { AgentEntry } from "./registry";
import { redactSecrets } from "../sanitize-external";
import type { SpanHandle, TracerLike } from "../tracing";
import { assertWithinQuota, type QuotaLimit } from "../quota";
import { assertAgentQuota, assertBudgetWindows } from "../team";
import { accountHasCapacity, accountRefOf, DEFAULT_MAX_PER_ACCOUNT, acquireAgentLock, findAgentLock, releaseAgentLock } from "../agent-lock";
import { initialEffortJumpState, MAX_EFFORT_LEVEL, planAutoJump, type AppliedCallProfile, type CallSelection, type EffortEscalationConfig, type EffortJumpState } from "../call-profile";
import type { ModelRouting } from "../providers/model-routing";
import { CompactionPausedError } from "../compaction/breaker";
import { DEFAULT_COMPACTION_CONFIG, type CompactionConfig } from "../compaction/engine";
import { completeWithCompaction } from "../compaction/runtime";
import { effectiveOutputCap, type OutputLimitConfig } from "../output-limit";
import { spawnedPermission, type SpawnRegistry } from "../spawn";
import { mostRestrictive } from "../permissions";
import { xmlSafeJson, type ParentSubagentRuntime } from "../subagents/types";
import { join } from "node:path";
import { BackgroundCompactor } from "../compaction/background";
import { TurnEventStream, type TurnObserver } from "../chat/turn-events";
import { safeReferenceDisplay } from "../providers/references";
import {
  continuePrompt,
  evaluateGoal,
  JudgeContinueError,
  JudgeStopError,
  reasonHash,
  type JudgeMode,
  type JudgeVerdict,
} from "../judge";
import {
  buildCheckpoint,
  budgetCheckpointDue,
  checkpointPath,
  NoProgressError,
  ProgressTracker,
  saveCheckpoint,
  segmentHash,
  toolCallPath,
  stepCheckpointDue,
  type NoProgressDecider,
} from "../loop-guard";

/** Identidade efetiva de quem atendeu o completion (F-31d). */
export interface EffectiveIdentity {
  provider: string;
  model: string;
  credentialRef?: string;
  quotaDomain: string;
  price?: PriceConfig;
}

/** Resolve a identidade efetiva a partir do provider/model que responderam. */
export type IdentityResolver = (provider: string, model: string) => EffectiveIdentity | undefined;

/** PL-7 (#668): an opaque hex run anywhere in the ref marks it non-displayable. */
const OPAQUE_HEX_RUN = /[a-f0-9]{32,}/i;

/**
 * PL-7 (#668): a served `provider/model` ref is displayable only when it passes the
 * Task 2 safe display rules (`safeReferenceDisplay`) and carries no opaque hex run;
 * unsafe external values are suppressed, never copied into results or UI.
 */
export function safeServedRef(ref: string): string | undefined {
  return safeReferenceDisplay(ref) === undefined || OPAQUE_HEX_RUN.test(ref) ? undefined : ref;
}

/**
 * PL-7 (#668): served identity collected after a primary completion. When a frozen
 * catalog is supplied (the `RunRuntime.registry` snapshot of the turn), the ref must
 * also be a declared model; collection and rendering never consult a reloaded registry.
 */
export function safeServedIdentity(provider: string, model: string, catalog?: ReadonlySet<string>): string | undefined {
  if (safeReferenceDisplay(provider) === undefined || safeReferenceDisplay(model) === undefined) return undefined;
  const ref = `${provider}/${model}`;
  if (safeServedRef(ref) === undefined) return undefined;
  return catalog !== undefined && !catalog.has(ref) ? undefined : ref;
}

/** Lock de salto por agente (M5): estado relido do ledger do mesmo run; resume mantém caps/baseline. */
class EffortEscalator {
  readonly #states = new Map<string, EffortJumpState>();

  constructor(private readonly ledger: Ledger, private readonly run: string, private readonly config: EffortEscalationConfig | undefined) {}
  get on(): boolean { return this.config?.auto === true; }

  level(agent: string, base: number): number {
    return this.on ? this.#state(agent, base).current : base;
  }

  jump(agent: string, base: number, segment: string): number | undefined {
    if (!this.on) return undefined;
    const state = this.#state(agent, base);
    const plan = planAutoJump(state, this.config!, segment);
    if (plan.allowed || plan.reason !== "segment_attempted") {
      this.ledger.recordEffortJump({
        run: this.run, agent, from: state.current, to: plan.level,
        delta: plan.allowed ? plan.delta : 0, baseline: plan.state.baseline,
        cumulative: plan.state.cumulative, allowed: plan.allowed, reason: plan.reason, segment,
      });
    }
    this.#states.set(agent, plan.state);
    return plan.allowed ? plan.level : undefined;
  }

  #state(agent: string, base: number): EffortJumpState {
    const cached = this.#states.get(agent);
    if (cached !== undefined) return cached;
    const last = this.ledger.lastEffortJump(this.run, agent);
    const level = (value: unknown): value is number =>
      typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_EFFORT_LEVEL;
    // Ledger corrompido não derruba o run: entrada fora de 0..4 é ignorada.
    if (last !== undefined && level(last.baseline) && level(last.to)
      && level(last.cumulative)) {
      const state: EffortJumpState = {
        baseline: last.baseline, current: last.to, cumulative: last.cumulative,
        ...(last.allowed || last.segment === undefined ? {} : { attemptedSegment: last.segment }),
      };
      this.#states.set(agent, state);
      return state;
    }
    const initial = initialEffortJumpState(base);
    this.#states.set(agent, initial);
    return initial;
  }
}
/**
 * Summary model/provider (CMP-13): `compaction.summaryModel` is resolved through
 * the registry. A model from another provider uses that provider; when it cannot
 * be resolved, the active model is kept instead of sending an invalid id that
 * would fail every compaction.
 */
function summaryTarget(
  compaction: CompactionConfig,
  active: { provider: Provider; model: ModelEntry },
  resolveModel?: (ref: string) => ModelEntry | undefined,
  providerFor?: (model: ModelEntry) => Provider,
): { provider: Provider; model: ModelEntry } {
  const ref = compaction.summaryModel;
  if (ref === undefined) return active;
  const entry = resolveModel?.(ref);
  if (entry === undefined) return active;
  if (entry.provider === active.model.provider) return { provider: active.provider, model: entry };
  const provider = providerFor?.(entry);
  return provider === undefined ? active : { provider, model: entry };
}

export interface SessionOptions {
  run: string;
  agent: string;
  credentialRef?: string;
  quotaDomain: string;
  cwd: string;
  provider: Provider;
  model: ModelEntry;
  /** Escolha do call profile (E1–E5); ausente = defaults do modelo. */
  call?: CallSelection;
  /** Limite de saída por tool (CMP-10); ausente = default 8000/5%. */
  outputLimit?: OutputLimitConfig;
  /** Compactação de sessão (S-17); ausente = default do ADR-0015. */
  compaction?: CompactionConfig;
  /** Resolve a model configured as `provider/id` (dedicated summary model, CMP-13). */
  resolveModel?: (ref: string) => ModelEntry | undefined;
  /** Provider of a model different from the active one (dedicated summary model). */
  providerFor?: (model: ModelEntry) => Provider;
  /** Recebe deltas de texto quando o provider suporta streaming (T3). */
  onToken?: (text: string) => void;
  /** Live turn observer (#600); absent = no event stream. */
  onTurnEvent?: TurnObserver;
  /** Unique turn id for the event stream; defaults to the run id. */
  turnId?: string;
  executor: ToolExecutor;
  ledger: Ledger;
  audit: Auditor;
  maxSteps: number;
  systemPrompt?: string;
  /** Tracing OTLP (F6-2); ausente = sem spans. */
  tracer?: TracerLike;
  /** Limites de quota por domínio (F6-3); ausente = sem enforcement. */
  quotaLimits?: Record<string, QuotaLimit>;
  /** Limites de time (F7-5): orçamentos por janela (#552) e quotas por agent. */
  teamLimits?: {
    sessionBudgetUsd?: number;
    weekBudgetUsd?: number;
    projectBudgetUsd?: number;
    agentQuotas?: Record<string, { dailyTokens?: number; monthlyCostUsd?: number }>;
  };
  /** Budget (F-05): aviso/limite derivados do ledger (enforcement nas partes 3–4). */
  budget?: BudgetConfig;
  /** Decisor TTY do esgotamento (B4); ausente = não interativo (grava checkpoint e para). */
  budgetDecide?: BudgetDecider;
  /** Custo máximo da cadeia por chamada (B9); ausente = sem reserva. */
  budgetReserve?: (model: ModelEntry, profile?: string) => number;
  /** Ambiente do run; vai ao ToolContext do shell (default: `process.env` no run_command). */
  env?: Record<string, string | undefined>;
  /** Caminhos que tools de escrita não podem alterar (ledger/auditoria). */
  protectedPaths?: readonly string[];
  /** Nomes exatos de variáveis removidos do shell (ex.: credentialRef). */
  secretEnvNames?: readonly string[];
  /** `allow-critical` da CLI (ADR-0027 slice 5a): vai ao ToolContext/hard-block gate. */
  allowCritical?: readonly string[];
  /** `allow-sensitive` da CLI (ADR-0027): promove normal para sensitive no gate/read_file. */
  allowSensitive?: readonly string[];
  agentProfile?: string;
  knownAgents?: readonly string[];
  /** Resolve a identidade efetiva quando o fallback troca provider/model (F-31d). */
  resolveIdentity?: IdentityResolver;
  /** PL-7 (#668): frozen catalog of declared `provider/id` refs; served identities are validated against it at collection. */
  servedCatalog?: ReadonlySet<string>;
  /** Sinal de cancelamento para interromper a sessão (F-06). */
  signal?: AbortSignal;
  /** Histórico de conversa (T1): system + turnos anteriores; o user do turno é `task`. */
  history?: ChatMessage[];
  /** Metadado dos anexos do turno (ADR-0026); vai na mensagem `user` gerada de `task`. */
  attachments?: AttachmentMeta[];
  /** Imagens do turno (ADR-0026), só runtime; vai na mensagem `user`. */
  images?: ImagePart[];
  /** Fração do limite de passos/orçamento em que o checkpoint é gravado (L5, #135); ausente = sem checkpoint. */
  checkpointAt?: number;
  /** Segmentos consecutivos sem mudança que disparam a pausa (L6, #135); ausente = sem guarda. */
  noProgressSegments?: number;
  /** Judge do objetivo (L4, #450): ausente ou "off" = sem juiz; "on"/"auto" ver ADR-0014. */
  judge?: JudgeMode;
  /** Decisor de não-progresso (L6); ausente = para seguro com `NoProgressError` (I-19). */
  onNoProgress?: NoProgressDecider;
  /** Escalada automática de effort (M5, ADR-0024); ausente = off. */
  effort?: EffortEscalationConfig;
  /** Hash da tarefa (nunca o prompt cru) para o resumo do checkpoint (L5, I-03/prompt não persistido). */
  taskHash?: string;
  /**
   * Subexecução in-process que compartilha a conta já travada pelo pai (#58):
   * não adquire/libera lock próprio. Ausente = comportamento normal.
   */
  inheritAgentLock?: boolean;
  /** Execuções simultâneas por conta (ADR-0037); default 2. */
  maxConcurrent?: number;
  /**
   * Routing scope of this run's approvals (#770/#805, spec §5): a subagent
   * generation sets parent/child/generation; absent = the parent's own
   * foreground run. Forwarded into every tool `ToolContext`.
   */
  approvalScope?: ApprovalScope;
}

export const DEFAULT_SYSTEM_PROMPT =
  "You are a coding agent; use the tools to inspect and change files in the working directory.";

/** Typed round limit: the turn ran out of rounds before a final answer. */
export class MaxRoundsError extends Error {
  readonly limit: number;
  readonly rounds: number;
  /** Named agent whose ceiling fired (multi-agent); absent for the main agent. */
  readonly agentName?: string;
  /** True when the budget decision "lower effort" cut the ceiling below the declared one. */
  readonly budgetCut: boolean;
  readonly action: string;
  constructor(limit: number, rounds: number, agentName?: string, budgetCut = false, message?: string) {
    const where = agentName === undefined ? "run.maxRoundsPerTurn" : `agents.${redactSecrets(agentName)}.maxSteps`;
    super(message ?? `stopped here: this task did not converge — the turn reached its round limit "${where}" = ${limit} after ${rounds} rounds; raise the limit in /config to continue`);
    this.name = "MaxRoundsError";
    this.limit = limit;
    this.rounds = rounds;
    this.budgetCut = budgetCut;
    this.action = `raise "${where}" in /config to continue`;
    if (agentName !== undefined) this.agentName = agentName;
  }
}

/** Typed turn limit: the session reached `run.maxTurns` before this prompt. */
export class MaxTurnsError extends Error {
  readonly limit: number;
  readonly turns: number;
  readonly action = 'raise "run.maxTurns" in /config to continue';
  constructor(limit: number, turns: number) {
    super(`stopped here: this task did not converge — the session reached its turn limit "run.maxTurns" = ${limit} after ${turns} turns; raise it in /config to continue`);
    this.name = "MaxTurnsError";
    this.limit = limit;
    this.turns = turns;
  }
}

/**
 * Typed stop (#909): the completion stayed empty (no text, no tool calls) after the
 * single inline retry. The run is stopped, never completed; the message is the
 * visible line the TUI renders for the turn.
 */
export class EmptyCompletionError extends Error {
  readonly code = "empty_completion";
  readonly action = "check the model/provider or rephrase the task";
  constructor(readonly step: number) {
    super(`stopped here: the model returned an empty completion twice (step ${step}; no text, no tool calls); the run is stopped, not completed`);
    this.name = "EmptyCompletionError";
  }
}

/**
 * Identidade de quem atendeu (F-31d): o resolver do app mapeia provider/model
 * para credencial, domínio de quota e preço; sem resolver, mantém a identidade
 * base (compatibilidade dos testes e chamadas diretas de sessão).
 */
function effectiveIdentityFor(
  resolve: IdentityResolver | undefined,
  response: CompletionResponse,
  fallbackModel: ModelEntry,
  credentialRef: string | undefined,
  quotaDomain: string,
): EffectiveIdentity {
  const provider = response.provider ?? fallbackModel.provider;
  const model = response.model ?? fallbackModel.id;
  const resolved = resolve?.(provider, model);
  if (resolved !== undefined) return resolved;
  return {
    provider,
    model,
    credentialRef,
    quotaDomain,
    ...(fallbackModel.price === undefined ? {} : { price: fallbackModel.price }),
  };
}

/** Resultado de handoff detectado em tool result. */
interface HandoffResult {
  handoff: true;
  to: string;
  draft: HandoffDraft;
  /** Caminhos citados pelo emissor; digeridos no created (F-25). */
  artifacts?: string[];
}

/** Verifica se o output de uma tool é um handoff. */
function isHandoffResult(output: string): HandoffResult | null {
  try {
    const p = JSON.parse(output);
    if (p?.handoff === true && typeof p.to === "string" && typeof p.draft === "object" && p.draft !== null) return p as HandoffResult;
  } catch { /* not JSON or not a handoff */ }
  return null;
}

function assertKnownTarget(call: { name: string; arguments: string }, knownAgents: readonly string[] | undefined): void {
  if (call.name !== "handoff" || knownAgents === undefined) return;
  const parsed = (() => { try { return JSON.parse(call.arguments) as { to?: unknown }; } catch { return {}; } })();
  if (typeof parsed.to === "string" && !knownAgents.includes(parsed.to)) throw new HandoffError("handoff_target_not_found", `destination agent "${parsed.to}" not found in the configuration`);
}

function budgetSpent(ledger: Ledger, run: string): { tokens: number; usd: number } {
  return ledger.readAll().reduce((acc, e) => e.run === redactSecrets(run)
    ? { tokens: acc.tokens + e.tokensIn + e.tokensOut, usd: acc.usd + (e.costUsd ?? 0) } : acc, { tokens: 0, usd: 0 });
}
function recordHandoffEvent(
  kind: HandoffEventKind,
  deps: { ledger: Ledger; audit: Auditor; run: string },
  artifact: HandoffArtifactV1,
  agent: string,
  extra?: { reason?: string },
) {
  // CAS (F-26): evento deduplicado devolve o existente sem repetir o audit
  if ((kind === "handoff.created" || kind === "handoff.received")
    && deps.ledger.readHandoffs().some((e) => e.kind === kind && e.handoff_id === handoffId(sanitizeHandoffArtifact(artifact)))) {
    return deps.ledger.recordHandoff(kind, deps.run, artifact, { agent, ...(extra ?? {}) });
  }
  const entry = deps.ledger.recordHandoff(kind, deps.run, artifact, { agent, ...(extra ?? {}) });
  deps.audit.append({ run: deps.run, agent, tipo: kind, payload: { handoff_id: entry.handoff_id, artifact: entry.artifact } });
  return entry;
}

/** Espera o ack do receptor com timeout (F-24); devolve "timeout" se estourou. */
async function awaitAck(perform: () => unknown, timeoutMs: number): Promise<"ok" | "timeout"> {
  const TIMEOUT = Symbol("ack_timeout");
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof TIMEOUT>((resolve) => { timer = setTimeout(() => resolve(TIMEOUT), timeoutMs); });
  try {
    const outcome = await Promise.race([Promise.resolve(perform()), timeout]);
    return outcome === TIMEOUT ? "timeout" : "ok";
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Detalhe recuperado do ledger quando o nível compacto foi truncado (F-25). */
function resumeDetail(ledger: Ledger, artifact: HandoffArtifactV1): string {
  if (artifact.truncated !== true || artifact.source_refs === undefined) return "";
  return ` recovery: ${JSON.stringify(readSourceRefs(ledger, artifact.source_refs))}`;
}
/** Remove segredos do prompt antes de enviar ao provider (I-03). */
const SECRET_KEY_NAME = /(token|secret|password|api[-_]?key|access[-_]?key)/i;

/** Redige mensagens estruturalmente (sem serializar/parsear JSON de novo). */
function scrubPrompt(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrubPrompt);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      key, SECRET_KEY_NAME.test(key) ? "[REDACTED]" : scrubPrompt(item),
    ]));
  }
  return typeof value === "string" ? redactSecrets(value) : value;
}

/** Redige segredos antes de qualquer prompt ir ao provider (I-03). */
export function safePrompt(messages: readonly ChatMessage[]): ChatMessage[] {
  return scrubPrompt(messages) as ChatMessage[];
}

/** Per-turn stream (#600); an absent observer still orders and drops. */
function turnStream(opts: { run: string; turnId?: string; onTurnEvent?: TurnObserver }): TurnEventStream {
  return new TurnEventStream({
    turnId: opts.turnId ?? opts.run,
    ...(opts.onTurnEvent === undefined ? {} : { observer: opts.onTurnEvent }),
  });
}
/** Routes executor lifecycle signals into the turn stream (#600). */
function toolObserver(stream: TurnEventStream): ToolContext["onToolEvent"] {
  return (event) => event.phase === "start"
    ? stream.toolStart(event.callId, event.name, event.arguments)
    : stream.toolEnd(event.callId, event.isError, event.callId, event.durationMs);
}

/**
 * Executa uma sessão single-agent: ciclo de completion, execução de tools e
 * registro de uso no ledger até o modelo devolver uma resposta sem tool calls.
 * Com `tracer`, gera spans run → step → provider.complete/tool.exec (F6-2).
 */
export async function runSession(
  opts: SessionOptions,
  task: string,
): Promise<{ final: string; steps: number; messages: ChatMessage[]; appended: ChatMessage[]; servedModels: string[] }> {
  const tracer = opts.tracer;
  const turnEvents = turnStream(opts);
  const turnUsage = { inputTokens: 0, outputTokens: 0 };
  /** PL-7 (#668): ordered set local to this run; only successful primary completions enter it. */
  const servedModels = new Set<string>();
  /** Uso de uma chamada auxiliar (resumo de compactação) entra no ledger/custo. */
  const recordAuxUsage = (response: CompletionResponse, model: ModelEntry, agent: string): void => {
    const identity = effectiveIdentityFor(opts.resolveIdentity, response, model, opts.credentialRef, opts.quotaDomain);
    opts.ledger.record({
      run: opts.run,
      agent,
      provider: identity.provider,
      model: identity.model,
      ...(identity.credentialRef === undefined ? {} : { credentialRef: identity.credentialRef }),
      quotaDomain: identity.quotaDomain,
      tokensIn: response.usage.inputTokens,
      tokensOut: response.usage.outputTokens,
    }, identity.price);
  };
  const rootSpan = tracer?.start(
    "run",
    { agent: redactSecrets(opts.agent), model: `${opts.model.provider}/${opts.model.id}`, run: redactSecrets(opts.run) },
  );
  // Histórico de chat sempre começa com system: sem ele, usa o prompt da config
  const history = opts.history === undefined
    ? undefined
    : opts.history[0]?.role === "system"
      ? opts.history
      : [{ role: "system" as const, content: opts.systemPrompt ?? DEFAULT_SYSTEM_PROMPT }, ...opts.history];
  const userMessage: ChatMessage = {
    role: "user",
    content: task,
    ...(opts.attachments === undefined ? {} : { attachments: opts.attachments }),
    ...(opts.images === undefined ? {} : { images: opts.images }),
  };
  const messages: ChatMessage[] = history === undefined
    ? [
        { role: "system", content: opts.systemPrompt ?? DEFAULT_SYSTEM_PROMPT },
        userMessage,
      ]
    : [...history, userMessage];
  // #367: mensagens do turno na ordem, preservadas mesmo se a compactação
  // substituir `messages` no meio do run.
  const appended: ChatMessage[] = [userMessage];
  // CMP-9: compactação sai do caminho crítico; o close do run aguarda o job em voo.
  const compactionBackground = new BackgroundCompactor({
    dir: join(opts.cwd, ".astro", "compaction"),
    run: opts.run,
    audit: opts.audit,
  });
  if (
    messages.some((message) => (message.images?.length ?? 0) > 0) &&
    opts.model.capabilities?.vision !== true
  ) {
    throw new VisionUnsupportedError(
      `model "${opts.model.provider}/${opts.model.id}" does not declare capabilities.vision; ` +
        "image attachments require a model with vision",
    );
  }
  /** Journal por sessão (F-03): dedup de calls idênticos no mesmo step. */
  const journal = new CallJournal();
  const knownAgents = opts.knownAgents ?? [];
  // L5/L6 (#135): guarda do loop, só quando configurada (app.ts passa config.run)
  const tracker = opts.noProgressSegments === undefined ? undefined : new ProgressTracker(opts.noProgressSegments);
  const escalator = new EffortEscalator(opts.ledger, opts.run, opts.effort);
  const escalationBase = opts.call?.lvl ?? 2;
  const escalates = escalator.on && opts.model.call?.effort !== undefined;
  let callSelection: CallSelection | undefined = opts.call === undefined ? undefined : { ...opts.call };
  if (escalates) callSelection = { ...(callSelection ?? {}), lvl: escalator.level(opts.agent, escalationBase) };
  let checkpointWritten = false;
  const touchedFiles: string[] = [];
  let budgetWarned = false;
  // Aumento aprovado (D-30) vale só para este run; não vaza para o config compartilhado.
  const runBudget = opts.budget === undefined ? undefined : { ...opts.budget };
  /** Aviso B3: antes e depois de cada step (o último step também avisa). */
  const maybeWarnBudget = (agent: string): void => {
    if (runBudget === undefined || budgetWarned) return;
    const status = budgetStatus(runBudget, opts.ledger);
    if (!status.warning) return;
    budgetWarned = true;
    opts.audit.append({ run: opts.run, agent, tipo: "budget.warning", payload: budgetWarningPayload(status) });
  };
  let ceilingRecorded = false;
  /** Teto físico também é reavaliado após o uso (último step não escapa, B10). */
  const checkCeiling = (agent: string): void => {
    if (runBudget?.hardCeilingUsd === undefined || ceilingRecorded) return;
    const status = budgetStatus(runBudget, opts.ledger);
    if (status.spentUsd === null) {
      ceilingRecorded = true;
      opts.audit.append({ run: opts.run, agent, tipo: "budget.exceeded",
        payload: { scope: status.scope, spentUsd: status.spentUsd, limitUsd: status.limitUsd, reason: "unknown_price" } });
      opts.ledger.recordBudgetExceeded({ run: opts.run, agent, exceeded_choice: "stop" });
      throw new BudgetExceededError("unknown_price", status);
    }
    if (!status.ceilingHit) return;
    ceilingRecorded = true;
    opts.audit.append({ run: opts.run, agent, tipo: "budget.ceiling_hit",
      payload: { scope: status.scope, spentUsd: status.spentUsd, hardCeilingUsd: runBudget.hardCeilingUsd } });
    opts.ledger.recordCeilingHit({ run: opts.run, agent, ceiling_hit: true });
    throw new BudgetExceededError("ceiling", status);
  };

  // Judge do objetivo (L4, #450): uma chamada, sem retry; falha nunca muda o sucesso.
  const judgeMode = opts.judge ?? "off";
  /** Sem sinal em `auto`: primeira completion, checkpoint gravado ou não-progresso retomado. */
  let judgeSignal = false;
  let completions = 0;
  /** Budget esgotado ou teto físico não permite a chamada extra (I-17/B10). */
  const judgeWithinBudget = (): boolean => {
    if (runBudget === undefined) return true;
    const status = budgetStatus(runBudget, opts.ledger);
    if (status.exhausted || status.ceilingHit) return false;
    // Preço desconhecido com teto físico: não dá para provar que a chamada cabe (B6).
    return !(runBudget.hardCeilingUsd !== undefined && status.spentUsd === null);
  };
  /** Governança da chamada extra: budget, quota e limites de time (I-17). */
  const judgeLimit = (): "budget_exhausted" | "quota_exhausted" | undefined => {
    if (!judgeWithinBudget()) return "budget_exhausted";
    try {
      assertWithinQuota(opts.ledger, opts.quotaLimits ?? {}, opts.quotaDomain);
      if (opts.teamLimits !== undefined) assertBudgetWindows(opts.ledger, opts.teamLimits, opts.run);
      if (opts.teamLimits?.agentQuotas !== undefined) assertAgentQuota(opts.ledger, opts.teamLimits.agentQuotas, opts.agent);
    } catch {
      return "quota_exhausted";
    }
    return undefined;
  };
  const judgeGoal = async (output: string, step: number): Promise<JudgeVerdict | undefined> => {
    if (judgeMode === "off") return undefined;
    completions += 1; // only an eligible completion counts for the `auto` gate
    if (judgeMode === "auto" && completions > 1 && !judgeSignal) return undefined;
    judgeSignal = false;
    throwIfAborted(opts.signal); // cancellation never becomes judge success (F-06)
    const limit = judgeLimit();
    if (limit !== undefined) {
      opts.audit.append({ run: opts.run, agent: opts.agent, tipo: "judge.skipped",
        payload: { step, reason: limit } });
      return undefined;
    }
    const result = await evaluateGoal({
      provider: opts.provider,
      model: opts.model,
      goal: task,
      output,
      ...(opts.agentProfile === undefined ? {} : { profile: opts.agentProfile }),
      ...(opts.signal === undefined ? {} : { signal: opts.signal }),
    });
    if (result.response !== undefined) recordAuxUsage(result.response, opts.model, opts.agent);
    if (result.ok) {
      opts.audit.append({ run: opts.run, agent: opts.agent, tipo: "judge.verdict",
        payload: { step, verdict: result.verdict.verdict, reasonHash: reasonHash(result.verdict.reason) } });
    } else {
      opts.audit.append({ run: opts.run, agent: opts.agent, tipo: "judge.failed",
        payload: { step, reason: result.failure } });
    }
    if (result.response !== undefined) {
      // B10/I-17: a chamada extra também não escapa do aviso nem do teto físico.
      maybeWarnBudget(opts.agent);
      checkCeiling(opts.agent);
    }
    return result.ok ? result.verdict : undefined;
  };

  if (opts.inheritAgentLock !== true) {
    ensureAgentCreated(
      opts.ledger,
      opts.audit,
      opts.run,
      opts.agent,
      opts.model.id,
      { provider: opts.model.provider, ...(opts.credentialRef === undefined ? {} : { credentialRef: opts.credentialRef }) },
      opts.agentProfile,
      undefined,
      opts.maxConcurrent,
    );
  }

  let failed = false;
  try {
    let effectiveMaxRounds = opts.maxSteps;
    let budgetCut = false;
    for (let step = 1; step <= effectiveMaxRounds; step++) {
      throwIfAborted(opts.signal); // safe point: no step starts after cancellation (F-06)
      // Quota (F6-3): bloqueia a chamada antes de gastar
      assertWithinQuota(opts.ledger, opts.quotaLimits ?? {}, opts.quotaDomain);
      // Budget (B3): avisa uma vez ao cruzar warnAt
      maybeWarnBudget(opts.agent);
      // Budget (B4/B9): reserva a cadeia e checa o teto antes da chamada
      const reserveUsd = opts.budget === undefined ? 0 : (opts.budgetReserve?.(opts.model, opts.agentProfile) ?? 0);
      // Team (F7-5): orçamentos por janela (#552) e quota do agent, somando o
      // ledger inteiro (antes da reserva para não deixar reserva órfã em erro de time).
      if (opts.teamLimits !== undefined) {
        assertBudgetWindows(opts.ledger, opts.teamLimits, opts.run);
      }
      if (opts.teamLimits?.agentQuotas !== undefined) {
        assertAgentQuota(opts.ledger, opts.teamLimits.agentQuotas, opts.agent);
      }
      if (opts.budget !== undefined) {
        const choice = await enforceBudget({
          budget: runBudget ?? opts.budget, ledger: opts.ledger, run: opts.run, agent: opts.agent, audit: opts.audit,
          reserveUsd,
          ...(opts.budgetDecide === undefined ? {} : { decide: opts.budgetDecide }),
        });
        // "baixar esforço" (B4): metade dos passos **restantes**, ao menos um
        if (choice === "lower_effort") {
          const lowered = Math.min(effectiveMaxRounds, step + Math.max(1, Math.floor((effectiveMaxRounds - step) / 2)));
          if (lowered < effectiveMaxRounds) {
            effectiveMaxRounds = lowered;
            budgetCut = true;
          }
        }
      }
      const releaseReserve = (): void => {
        if (opts.budget !== undefined && reserveUsd > 0) {
          opts.ledger.recordBudgetReleased({ run: opts.run, agent: opts.agent, released: reserveUsd });
        }
      };
      // Live round signal (#600): the index orders events and is never rendered
      // as a progress counter; the budget may already have lowered the ceiling.
      turnEvents.roundStart(step);
      const stepSpan = tracer?.start("step", { step, agent: redactSecrets(opts.agent) }, rootSpan);
      const providerSpan = tracer?.start(
        "provider.complete",
        { model: opts.model.id, provider: opts.model.provider },
        stepSpan ?? rootSpan,
      );
      // #909: an empty completion is retried once inline, in the same step, with the
      // identical request (nothing injected into `messages`, no extra step consumed).
      const completeStep = (): Promise<CompletionResponse> => completeWithCompaction(messages, {
        ledger: opts.ledger,
        audit: opts.audit,
        run: opts.run,
        agent: () => opts.agent,
        window: () => opts.model.context,
        provider: () => opts.model.provider,
        model: () => opts.model.id,
        compaction: opts.compaction ?? DEFAULT_COMPACTION_CONFIG,
        background: compactionBackground,
        ...(opts.signal === undefined ? {} : { signal: opts.signal }),
        complete: (current) => opts.provider.complete({
          model: opts.model.id,
          messages: safePrompt(current),
          tools: opts.executor.defs(),
          ...(opts.agentProfile === undefined ? {} : { profile: opts.agentProfile }),
          ...(callSelection === undefined ? {} : { call: callSelection }),
          ...(opts.onToken === undefined ? {} : { onToken: opts.onToken }),
          // Live reasoning channel (#679): deltas go to the turn stream, never to onToken.
          onReasoningDelta: (delta) => turnEvents.reasoningDelta(delta),
          // Live answer channel (#729): the same chunk that reaches `onToken` reaches the
          // turn stream, so the streaming answer has exactly one renderer.
          onAnswerDelta: (delta) => turnEvents.answerDelta(delta),
        }, opts.signal),
        summarize: (input, signal) => {
          const compactionConfig = opts.compaction ?? DEFAULT_COMPACTION_CONFIG;
          const target = summaryTarget(
            compactionConfig,
            { provider: opts.provider, model: opts.model },
            opts.resolveModel,
            opts.providerFor,
          );
          return target.provider.complete({
            model: target.model.id,
            messages: safePrompt(input),
            tools: undefined,
            purpose: "cheap",
            ...(opts.agentProfile === undefined ? {} : { profile: opts.agentProfile }),
          }, signal ?? opts.signal).then((summary) => {
            recordAuxUsage(summary, target.model, opts.agent);
            return summary.content;
          });
        },
      }).catch((error) => {
        releaseReserve();
        throw error;
      });
      let response = await completeStep();
      // #909: empty completion = blank content and no tool calls. The spent call still
      // counts (ledger), the single retry is audited, and history is not touched.
      if (response.toolCalls.length === 0 && response.content.trim() === "") {
        recordAuxUsage(response, opts.model, opts.agent);
        opts.audit.append({ run: opts.run, agent: opts.agent, tipo: "turn.empty_retry", payload: { step } });
        response = await completeStep();
      }
      tracer?.end(providerSpan, {
        "tokens.in": response.usage.inputTokens,
        "tokens.out": response.usage.outputTokens,
      });
      turnUsage.inputTokens += response.usage.inputTokens;
      turnUsage.outputTokens += response.usage.outputTokens;
      // Runtime-only reasoning (#600): observed here, never stored on a message.
      if (response.reasoning !== undefined) turnEvents.reasoning(response.reasoning);

      const identity = effectiveIdentityFor(
        opts.resolveIdentity, response, opts.model, opts.credentialRef, opts.quotaDomain,
      );
      // PL-7 (#668): collect the effective safe identity only after the primary
      // response completed; auxiliary calls (judge/compaction) and children
      // created by `spawn_agent` run their own loop and never enter this set.
      const servedRef = safeServedIdentity(identity.provider, identity.model, opts.servedCatalog);
      if (servedRef !== undefined) servedModels.add(servedRef);
      const usage = opts.ledger.record(
        {
          run: opts.run,
          agent: opts.agent,
          provider: identity.provider, // C6/F-31d: effective provider, not the wrapper
          model: identity.model,
          credentialRef: identity.credentialRef,
          quotaDomain: identity.quotaDomain,
          ...(opts.agentProfile === undefined ? {} : { profile: opts.agentProfile }),
          ...(response.fallbacks === undefined || response.fallbacks.length === 0
            ? {}
            : { fallbacks: response.fallbacks }),
          tokensIn: response.usage.inputTokens,
          tokensOut: response.usage.outputTokens,
          callHashes: hashToolCalls(response.toolCalls),
          ...callUsageFields(response.call),
        },
        identity.price,
      );
      if (opts.budget !== undefined && reserveUsd > 0) {
        opts.ledger.recordBudgetReleased({ run: opts.run, agent: opts.agent, released: reserveUsd,
          ...(usage.costUsd === null ? {} : { actual_cost: usage.costUsd }) });
      }
      maybeWarnBudget(opts.agent);
      checkCeiling(opts.agent);

      // L5 (#135): checkpoint uma única vez ao atingir a fração do limite de passos ou de budget
      if (opts.checkpointAt !== undefined && !checkpointWritten) {
        // Gasto do escopo (day/month/project/use-as-you-go), não só deste run:
        // um run que começa com o escopo já acima da fração precisa do checkpoint
        const scope = runBudget === undefined ? undefined : budgetStatus(runBudget, opts.ledger);
        const limitUsd = runBudget?.limitUsd ?? runBudget?.hardCeilingUsd ?? undefined;
        const stepDue = stepCheckpointDue(step, effectiveMaxRounds, opts.checkpointAt);
        const budgetDue = limitUsd !== undefined && scope?.spentUsd !== null && scope?.spentUsd !== undefined
          && budgetCheckpointDue(scope.spentUsd, limitUsd, opts.checkpointAt);
        if (stepDue || budgetDue) {
          checkpointWritten = true;
          const checkpoint = buildCheckpoint({
            // nunca o prompt cru: só taskHash (o prompt do usuário não é persistido)
            summary: response.content.trim() === ""
              ? (opts.taskHash === undefined ? "[task not recorded]" : `task #${opts.taskHash}`)
              : response.content,
            changedFiles: touchedFiles,
            nextStep: `continue from step ${step + 1}`,
          }, opts.cwd);
          saveCheckpoint(checkpoint, checkpointPath(opts.cwd, opts.run, opts.agent));
          opts.audit.append({ run: opts.run, agent: opts.agent, tipo: "loop.checkpoint",
            payload: { step, trigger: stepDue ? "steps" : "budget" } });
          judgeSignal = true; // sinal do `auto` (L4)
        }
      }

      if (response.toolCalls.length === 0) {
        // #909: still empty after the single inline retry — checked before the judge.
        // The run stops here and is never recorded as completed (I-04/I-19).
        if (response.content.trim() === "") {
          opts.audit.append({ run: opts.run, agent: opts.agent, tipo: "judge.skipped",
            payload: { step, reason: "empty_completion" } });
          opts.audit.append({ run: opts.run, agent: opts.agent, tipo: "run.stopped",
            payload: { reason: "empty_completion" } });
          tracer?.end(stepSpan, { "tool.calls": 0, stop: "empty_completion" });
          throw new EmptyCompletionError(step);
        }
        // L4 (#450): juiz antes de declarar sucesso; falha volta ao caminho normal.
        const verdict = await judgeGoal(response.content, step);
        if (verdict?.verdict === "stop") {
          tracer?.end(stepSpan, { "tool.calls": 0, judge: "stop" });
          throw new JudgeStopError();
        }
        if (verdict?.verdict === "continue") {
          // O juiz disse "não concluído": a próxima completion volta ao juiz (não todo turno).
          judgeSignal = true;
          if (step >= effectiveMaxRounds) {
            tracer?.end(stepSpan, { "tool.calls": 0, judge: "continue_exhausted" });
            throw new JudgeContinueError();
          }
          const assistantMessage: ChatMessage = { role: "assistant", content: response.content };
          const nudge: ChatMessage = { role: "user", content: continuePrompt(verdict.reason) };
          messages.push(assistantMessage, nudge);
          appended.push(assistantMessage, nudge);
          tracer?.end(stepSpan, { "tool.calls": 0, judge: "continue" });
          continue; // bounded by maxSteps and by the physical ceiling (B10)
        }
        opts.ledger.recordState(opts.run, "completed", { agent: opts.agent });
        if (opts.inheritAgentLock !== true) {
          ensureAgentDestroyed(opts.ledger, opts.audit, opts.run, opts.agent, "completed");
        }
        tracer?.end(stepSpan, { "tool.calls": 0 });
        tracer?.end(rootSpan, { status: "ok", steps: step });
        appended.push({ role: "assistant", content: response.content });
        turnEvents.turnEnd("done", turnUsage);
        return { final: response.content, steps: step, messages, appended, servedModels: [...servedModels] };
      }

      const assistantMessage: ChatMessage = {
        role: "assistant",
        content: response.content,
        toolCalls: response.toolCalls,
      };
      messages.push(assistantMessage);
      appended.push(assistantMessage);

      let toolErrors = 0;
      const stepTouched: string[] = [];
      for (const call of response.toolCalls) {
        throwIfAborted(opts.signal); // safe point: no new tool after cancellation (I-16)
        assertKnownTarget(call, knownAgents);
        const toolSpan = tracer?.start(
          "tool.exec",
          { tool: call.name, agent: redactSecrets(opts.agent) },
          stepSpan ?? rootSpan,
        );
        const result = await opts.executor.run(
          {
            cwd: opts.cwd,
            run: opts.run,
            agent: opts.agent,
            step,
            journal,
            knownAgents,
            allow: [...opts.executor.allow],
            maxSteps: effectiveMaxRounds,
            outputLimitTokens: effectiveOutputCap(opts.outputLimit, opts.model.context),
            onToolEvent: toolObserver(turnEvents),
            ...(opts.signal === undefined ? {} : { signal: opts.signal }),
            ...(opts.env === undefined ? {} : { env: opts.env }),
            ...(opts.protectedPaths === undefined ? {} : { protectedPaths: opts.protectedPaths }),
            ...(opts.secretEnvNames === undefined ? {} : { secretEnvNames: opts.secretEnvNames }),
            ...(opts.allowCritical === undefined && opts.allowSensitive === undefined ? {} : { allowCritical: opts.allowCritical, allowSensitive: opts.allowSensitive }),
            ...(opts.approvalScope === undefined ? {} : { approvalScope: opts.approvalScope }),
          },
          call,
        );
        tracer?.end(toolSpan, { isError: result.isError === true });
        const toolMessage: ChatMessage = { role: "tool", content: redactSecrets(result.output), toolCallId: call.id };
        messages.push(toolMessage);
        appended.push(toolMessage);
        // L6 (#135): sinal do segmento = arquivos tocados pelas tools + erros
        if (result.isError === true) toolErrors++;
        const touched = toolCallPath(call.arguments);
        if (touched !== undefined) {
          stepTouched.push(touched);
          touchedFiles.push(touched);
        }

        // Detectar handoff no resultado
        const handoff = call.name === "handoff" ? isHandoffResult(result.output) : null;
        if (handoff) {
          // Compactação estruturada (F-25): nível compacto + source_refs do ledger
          const compacted = compactDraft(handoff.draft);
          const bounds = opts.ledger.seqBoundsOfRun(opts.run);
          const entry = recordHandoffEvent("handoff.created", { ledger: opts.ledger, audit: opts.audit, run: opts.run },
            buildHandoffArtifact({ run: opts.run, from: opts.agent, to: handoff.to, sourceStep: step,
              budgetSpent: budgetSpent(opts.ledger, opts.run), draft: compacted.draft,
              sourceRefs: { ledger_id: opts.ledger.id(), seq_start: bounds?.start ?? 1, seq_end: bounds?.end ?? 1 },
              ...(handoff.artifacts === undefined ? {} : { artifacts: digestArtifacts(opts.cwd, handoff.artifacts) }),
              compaction: compacted.compaction,
              ...(compacted.truncated ? { truncation: { truncated: true, originalTokens: compacted.originalTokens, returnedTokens: compacted.returnedTokens } } : {}),
              ...(opts.agentProfile === undefined ? {} : { fromProfile: opts.agentProfile }) }), opts.agent);
          // CAS (F-26): created já recebido em outro processo → sem reexecutar, segue o fluxo
          if (scanHandoffs(opts.ledger, opts.run).find((h) => h.handoff_id === entry.handoff_id)?.state === "completed") {
            continue;
          }
          tracer?.end(stepSpan, { handoff: redactSecrets(handoff.to) });
          tracer?.end(rootSpan, { status: "handoff", to: redactSecrets(handoff.to) });
          throw { name: "HandoffSignal", to: handoff.to, artifact: entry.artifact, step };
        }
      }
      // L6 (#135): segmentos iguais consecutivos → audit + pergunta; sem "continuar", para seguro
      const stepSegment = tracker === undefined ? undefined : segmentHash(stepTouched, toolErrors);
      if (tracker !== undefined && opts.noProgressSegments !== undefined
          && stepSegment !== undefined && tracker.record(stepSegment)) {
        opts.audit.append({ run: opts.run, agent: opts.agent, tipo: "loop.no_progress",
          payload: { step, segments: opts.noProgressSegments } });
        // M5 (#451): sobe o esforço antes de pausar; sem salto permitido, fluxo normal.
        const jumped = escalates ? escalator.jump(opts.agent, escalationBase, stepSegment) : undefined;
        if (jumped !== undefined) {
          callSelection = { ...(callSelection ?? {}), lvl: jumped };
          tracker.reset();
          tracer?.end(stepSpan);
          continue;
        }
        const proceed = opts.onNoProgress === undefined
          ? false
          : await opts.onNoProgress({ run: opts.run, agent: opts.agent, step, segments: opts.noProgressSegments });
        if (!proceed) throw new NoProgressError(opts.noProgressSegments, step);
        tracker.reset();
        judgeSignal = true; // sinal do `auto` (L4)
      }
      tracer?.end(stepSpan);
    }
    tracer?.end(rootSpan, { status: "max_rounds" });
    throw new MaxRoundsError(effectiveMaxRounds, effectiveMaxRounds, undefined, budgetCut);
  } catch (error) {
    failed = true;
    // HandoffSignal transfere o controle ao caller e não grava run_state:
    // single+handoff não é retomável por planResume (multi-agent tem loop próprio).
    if (!errorHasHandoffName(error)) {
      const reason = interruptReason(error, opts.signal);
      try {
        opts.ledger.recordState(opts.run, "interrupted", {
          agent: opts.agent,
          reason,
        });
      } finally {
        if (opts.inheritAgentLock !== true) {
          releaseOnFailure(opts.ledger, opts.audit, opts.run, opts.agent, lockReason(error, opts.signal));
        }
      }
    }
    if (rootSpan !== undefined && !errorHasHandoffName(error)) {
      tracer?.end(rootSpan, {
        status: "error",
        "error.class": interruptReason(error, opts.signal),
      });
    }
    turnEvents.turnEnd(isAbortError(error, opts.signal) ? "cancelled" : "failed", turnUsage);
    throw error;
  } finally {
    await compactionBackground.close();
    // O resumo em background grava usage no ledger; reavalia o teto depois de
    // drenar. Se o corpo já falhou, preserva o erro terminal (I-04): o ceiling
    // continua auditado, mas não sobrescreve a causa real da parada.
    try {
      checkCeiling(opts.agent);
    } catch (error) {
      if (!failed) throw error;
    }
  }
}

function errorHasHandoffName(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: unknown }).name === "HandoffSignal"
  );
}

/** Campos de usage do call profile (E7); vazio quando o provider não ecoa. */
function callUsageFields(call: AppliedCallProfile | undefined): {
  lvl?: number;
  effort?: string;
  thinking?: string;
  "param.stripped"?: AppliedCallProfile["stripped"];
} {
  if (call === undefined) return {};
  return {
    ...(call.lvl === undefined ? {} : { lvl: call.lvl }),
    ...(call.effort === undefined ? {} : { effort: call.effort }),
    ...(call.thinking === undefined ? {} : { thinking: call.thinking }),
    ...(call.stripped.length === 0 ? {} : { "param.stripped": call.stripped }),
  };
}

/** Razão registrada no `run_state interrupted`: abort vira "cancelled" (F-06). */
function interruptReason(error: unknown, signal?: AbortSignal): string {
  if (isAbortError(error, signal)) return "cancelled";
  if (error instanceof CompactionPausedError) return "compaction_paused";
  if (error instanceof SwapDeniedError) return "swap_denied";
  if (error instanceof BudgetExceededError) return "budget_exceeded";
  if (error instanceof NoProgressError) return "no_progress";
  if (error instanceof JudgeStopError) return "judge_stop";
  if (error instanceof JudgeContinueError) return "judge_continue_exhausted";
  if (error instanceof EmptyCompletionError) return "empty_completion";
  return error instanceof Error ? error.name : String(error);
}

/** Reason for `agent.destroyed` when the account is released; MaxRounds has a stable name. */
function lockReason(error: unknown, signal?: AbortSignal): string {
  if (error instanceof MaxRoundsError) return "max_rounds";
  return interruptReason(error, signal);
}

/** Código estável do erro de checkpoint: errno curto, nunca mensagem/caminho (I-03). */
function checkpointErrorCode(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && /^[A-Za-z0-9._-]{1,32}$/.test(code)) return code;
  }
  return "checkpoint_error";
}

/**
 * Libera a conta do agente quando o run termina em erro (A4): sem isso o
 * `agent.created` fica sem `destroyed` e o próximo run falha `account_locked`.
 * Falha na liberação não mascara o erro original; a varredura de órfãos cobre
 * processo morto (não uma falha de I/O no PID atual).
 */
function releaseOnFailure(
  ledger: Ledger,
  audit: Auditor,
  run: string,
  agentId: string,
  reason: string,
): void {
  try {
    ensureAgentDestroyed(ledger, audit, run, agentId, reason);
  } catch {
    // Ledger indisponível: preserva o erro que interrompeu o run.
  }
}

/** Está ativo? Mesma reconstrução usada pelo lock (identity não reativa destruído). */
function agentActive(ledger: Ledger, run: string, agentId: string): boolean {
  return findAgentLock(ledger, run, agentId) !== undefined;
}

export interface AgentIdentity {
  provider: string;
  /** Nome da variável; nunca o valor (I-03). */
  credentialRef?: string;
}

/** Garante um `agent.created` e o lock exclusivo da conta (idempotente; reabre agente já destruído - F-22). */
function ensureAgentCreated(
  ledger: Ledger,
  audit: Auditor,
  run: string,
  agentId: string,
  model: string,
  identity: AgentIdentity,
  profile?: string,
  parentAgentId?: string,
  maxConcurrent: number = DEFAULT_MAX_PER_ACCOUNT,
): void {
  if (agentActive(ledger, run, agentId)) return;
  acquireAgentLock(ledger, audit, {
    run,
    agent_id: agentId,
    session_id: run,
    model,
    provider: identity.provider,
    ...(identity.credentialRef === undefined ? {} : { credentialRef: identity.credentialRef }),
    ...(profile === undefined ? {} : { profile }),
    ...(parentAgentId === undefined ? {} : { parent_agent_id: parentAgentId }),
    maxConcurrent,
  });
}

/** Garante um `agent.destroyed` e libera o lock (só se ativo e nosso; ledger → audit, ADR-0008 A5). */
function ensureAgentDestroyed(ledger: Ledger, audit: Auditor, run: string, agentId: string, reason: string): void {
  const lock = findAgentLock(ledger, run, agentId);
  if (lock === undefined) return;
  // Lock de outro processo vivo não é nosso: a aquisição falhou e nada a liberar.
  if (lock.pid !== undefined && lock.pid !== process.pid) return;
  releaseAgentLock(ledger, audit, {
    run,
    agent_id: agentId,
    reason,
    ...(lock.pid === undefined ? {} : { pid: lock.pid }),
    seq: lock.seq,
  });
}

/** Opções para sessão multi-agent. */
export interface MultiAgentSessionOptions {
  run: string;
  credentialRef?: string;
  /** Identidade de credencial por modelo; default provider do modelo + credentialRef base. */
  identityFor?: (model: ModelEntry) => AgentIdentity;
  quotaDomain: string;
  cwd: string;
  provider: Provider;
  registry: { requireAgent(name: string): AgentEntry; getAgent(name: string): AgentEntry | undefined; listAgentNames?(): string[]; resolveModel?(agent: AgentEntry): ModelEntry; get?(key: string): ModelEntry | undefined };
  baseModel: ModelEntry;
  baseExecutor: ToolExecutor;
  ledger: Ledger;
  audit: Auditor;
  baseMaxSteps: number;
  /** Execuções simultâneas por conta (ADR-0037); default 2. */
  maxConcurrent?: number;
  /**
   * Routing scope of this run's approvals (#770/#805, spec §5): a subagent
   * generation sets parent/child/generation; absent = the parent's own
   * foreground run. Forwarded into every tool `ToolContext`.
   */
  approvalScope?: ApprovalScope;
  baseSystemPrompt?: string;
  /** Seção `## Memory` já montada; acompanha o override de cada agent (review #579). */
  memorySection?: string;
  entryAgent: string;
  /**
   * Declarative creation hook (#602): fired once, after the entry agent holds
   * its account slot, so a rule can never take the parent's own execution.
   */
  declarativeSpawn?: () => void;
  /** Tracing OTLP (F6-2); ausente = sem spans. */
  tracer?: TracerLike;
  /** Recebe deltas de texto quando o provider suporta streaming (T3). */
  onToken?: (text: string) => void;
  /** Live turn observer (#600); absent = no event stream. */
  onTurnEvent?: TurnObserver;
  /** Unique turn id for the event stream; defaults to the run id. */
  turnId?: string;
  /** Limites de quota por domínio (F6-3); ausente = sem enforcement. */
  quotaLimits?: Record<string, QuotaLimit>;
  /** Limites de time (F7-5): orçamentos por janela (#552) e quotas por agent. */
  teamLimits?: {
    sessionBudgetUsd?: number;
    weekBudgetUsd?: number;
    projectBudgetUsd?: number;
    agentQuotas?: Record<string, { dailyTokens?: number; monthlyCostUsd?: number }>;
  };
  /** Budget (F-05): aviso/limite derivados do ledger (enforcement nas partes 3–4). */
  budget?: BudgetConfig;
  /** Decisor TTY do esgotamento (B4); ausente = não interativo (grava checkpoint e para). */
  budgetDecide?: BudgetDecider;
  /** Custo máximo da cadeia por chamada (B9); ausente = sem reserva. */
  budgetReserve?: (model: ModelEntry, profile?: string) => number;
  /** Ambiente do run; vai ao ToolContext do shell. */
  env?: Record<string, string | undefined>;
  /** Caminhos que tools de escrita não podem alterar (ledger/auditoria). */
  protectedPaths?: readonly string[];
  /** Nomes exatos de variáveis removidos do shell (ex.: credentialRef). */
  secretEnvNames?: readonly string[];
  /** `allow-critical` da CLI (ADR-0027 slice 5a): vai ao ToolContext/hard-block gate. */
  allowCritical?: readonly string[];
  /** `allow-sensitive` da CLI (ADR-0027): promove normal para sensitive no gate/read_file. */
  allowSensitive?: readonly string[];
  /** Timeout do ack de handoff (F-24, D-15); default 30000ms. */
  ackTimeoutMs?: number;
  /** Ack do receptor (F-24); default lê o artefato do ledger e grava received. */
  ackHandoff?: (artifact: HandoffArtifactV1, receiverAgent: string) => unknown;
  /** Resolve a identidade efetiva quando o fallback troca provider/model (F-31d). */
  resolveIdentity?: IdentityResolver;
  /** PL-7 (#668): frozen catalog of declared `provider/id` refs; served identities are validated against it at collection. */
  servedCatalog?: ReadonlySet<string>;
  /** Sinal de cancelamento para interromper a sessão (F-06). */
  signal?: AbortSignal;
  /** Fração do limite do agente ativo em que o checkpoint é gravado (L5, #135); ausente = sem checkpoint. */
  checkpointAt?: number;
  /** Segmentos consecutivos sem mudança do agente ativo que disparam a pausa (L6, #135); ausente = sem guarda. */
  noProgressSegments?: number;
  /** Decisor de não-progresso (L6); ausente = para seguro com `NoProgressError` (I-19). */
  onNoProgress?: NoProgressDecider;
  /** Escalada automática de effort (M5, ADR-0024); ausente = off. */
  effort?: EffortEscalationConfig;
  /** Hash da tarefa (nunca o prompt cru) para o resumo do checkpoint (L5, I-03). */
  taskHash?: string;
  /** Escolha do call profile (E1–E5); ausente = defaults do modelo. */
  call?: CallSelection;
  /** Limite de saída por tool (CMP-10); ausente = default 8000/5%. */
  outputLimit?: OutputLimitConfig;
  /** Compactação de sessão (S-17); ausente = default do ADR-0015. */
  compaction?: CompactionConfig;
  /** Subagentes nascidos em runtime (C4a); ausente = só agents declarados. */
  spawns?: SpawnRegistry;
  /** Gate de aprovação de troca (F-19): o runtime injeta; ausente = sem gate (componente interno). */
  approveSwap?: SwapApprover;
  /** Provider por modelo/agent (F-31d): sem ele, todos usam `provider`. */
  providerFor?: (model: ModelEntry, profile?: string, routing?: ModelRouting) => Provider;
  /** Nome do agente corrente compartilhado com os wrappers (atribui swap.*). */
  activeAgent?: { name: string };
  /**
   * Task 9 (#773, spec §5): live parent subagent runtime. Its handoff guard
   * refuses a handoff while children are active/paused, a checkpoint is
   * missing, the receiver preflight fails or a close timed out. Optional and
   * inert until Task 10 composition.
   */
  subagents?: ParentSubagentRuntime;
}

/**
 * Executa uma sessão multi-agent com handoff.
 * Começa no `entryAgent` e troca de agent quando a tool `handoff` é chamada.
 * Enforca `maxSteps` global (soma de todos) e por agent.
 */
export async function runMultiAgentSession(
  opts: MultiAgentSessionOptions,
  task: string,
): Promise<{ final: string; steps: number; agentsUsed: string[]; servedModels: string[] }> {
  const turnEvents = turnStream(opts);
  const turnUsage = { inputTokens: 0, outputTokens: 0 };
  const agentsUsed: string[] = [];
  /** PL-7 (#668): ordered set local to this run; handoffs contribute in execution order (A→B→A => A,B). */
  const servedModels = new Set<string>();
  let currentAgentName = opts.entryAgent;
  let currentAgent = opts.registry.requireAgent(currentAgentName);
  /** Resolve o model do agent no instanciamento (F-29, ADR-0007): profile da pool ou model direto; sem resolvedor usa o base (compat). */
  const modelFor = (agent: AgentEntry): ModelEntry => opts.registry.resolveModel !== undefined ? opts.registry.resolveModel(agent) : opts.baseModel;
  const identityOf = (model: ModelEntry): AgentIdentity =>
    opts.identityFor?.(model) ?? {
      provider: model.provider,
      ...(model.provider === opts.baseModel.provider && opts.credentialRef !== undefined
        ? { credentialRef: opts.credentialRef }
        : {}),
    };

  let currentModel = modelFor(currentAgent);
  /** Gate de troca por handoff (F-19, I-08): só quando a identidade efetiva muda. */
  const approveHandoff = async (fromModel: ModelEntry, fromAgent: AgentEntry, toModel: ModelEntry, toAgent: AgentEntry): Promise<void> => {
    if (opts.approveSwap === undefined) return;
    if (fromModel.provider === toModel.provider && fromModel.id === toModel.id && fromAgent.profile === toAgent.profile) return;
    const request: SwapRequest = {
      run: opts.run,
      agent: currentAgentName,
      from: { provider: fromModel.provider, model: fromModel.id, ...(fromAgent.profile === undefined ? {} : { profile: fromAgent.profile }) },
      to: { provider: toModel.provider, model: toModel.id, ...(toAgent.profile === undefined ? {} : { profile: toAgent.profile }) },
      reason: "handoff",
    };
    if (!(await opts.approveSwap(request))) throw new SwapDeniedError(request, "denied");
  };
  let currentMaxSteps = currentAgent.maxSteps ?? opts.baseMaxSteps;
  /**
   * Override do agent entra com a memória no fim: um `agents.<nome>.systemPrompt`
   * não pode apagar a memória do run (review #579).
   */
  const agentPromptOf = (prompt: string | undefined): string | undefined => {
    if (prompt === undefined || opts.memorySection === undefined) return prompt;
    return `${prompt}\n\n${opts.memorySection}`;
  };
  let currentSystemPrompt = agentPromptOf(currentAgent.systemPrompt) ?? opts.baseSystemPrompt;
  let step = 0;
  let agentSteps = 0; // steps do agent atual
  /** Teto de escopo do agent atual (I-02): máximo de tools disponíveis no baseExecutor. */
  let currentCeiling: Set<string> = new Set(opts.baseExecutor.allow);
  let currentTools: Set<string> = currentAgent.tools ? new Set(currentAgent.tools) : new Set();
  // #805: a named agent is child-derived — `subagent` never reaches its model-facing allowlist (ADR-0008 amendment, I-01).
  currentTools.delete("subagent");
  /** Handoff ack nesta sessão; falha pós-ack grava handoff.failed (F-24). */
  let activeHandoff: { handoff_id: string; artifact: HandoffArtifactV1 } | undefined;
  const ackTimeoutMs = opts.ackTimeoutMs ?? DEFAULT_ACK_TIMEOUT_MS;
  // CMP-9: um único job em voo por run, com artefato por agent.
  const compactionBackground = new BackgroundCompactor({
    dir: join(opts.cwd, ".astro", "compaction"),
    run: opts.run,
    audit: opts.audit,
  });
  // L5/L6 (#135): checkpoint por agente ativo e guarda de não-progresso por agente.
  const checkpointedAgents = new Set<string>();
  const progressByAgent = new Map<string, ProgressTracker>();
  const escalator = new EffortEscalator(opts.ledger, opts.run, opts.effort);
  const callByAgent = new Map<string, CallSelection>();
  const escalationBase = opts.call?.lvl ?? 2;
  const callFor = (agent: string, agentModel: ModelEntry): CallSelection | undefined => {
    if (!escalator.on || agentModel.call?.effort === undefined) return opts.call;
    const selection = callByAgent.get(agent) ?? { ...(opts.call ?? {}), lvl: escalator.level(agent, escalationBase) };
    callByAgent.set(agent, selection);
    return selection;
  };
  const touchedFiles: string[] = [];

  const messages: ChatMessage[] = [
    { role: "system", content: currentSystemPrompt ?? DEFAULT_SYSTEM_PROMPT },
    { role: "user", content: task },
  ];
  /** Histórico por agent: o retorno do filho não apaga o contexto do orchestrator (A9). */
  const agentState = new Map<string, { messages: ChatMessage[]; systemPrompt?: string }>();
  const saveAgentState = (name: string): void => {
    agentState.set(name, { messages: [...messages], systemPrompt: currentSystemPrompt });
  };
  const restoreAgentState = (name: string): boolean => {
    const saved = agentState.get(name);
    if (saved === undefined) return false;
    messages.length = 0;
    messages.push(...saved.messages);
    currentSystemPrompt = saved.systemPrompt;
    return true;
  };
  /** Journal por sessão (F-03): dedup de calls idênticos no mesmo step, compartilhado entre executores. */
  const journal = new CallJournal();
  /** Agents resolvíveis: declarados + subagentes deste run (C4a). */
  const resolveAgent = (name: string): AgentEntry | undefined => {
    const declared = opts.registry.getAgent(name);
    if (declared !== undefined) return declared;
    const spawned = opts.spawns?.get(name);
    return spawned === undefined ? undefined : opts.spawns!.toAgentEntry(
      spawned,
      opts.baseSystemPrompt,
      // #602: a declared mould keeps its own restriction; a model-spawned child
      // has none and inherits the caller's, as before.
      spawnedPermission(spawned, currentAgent.permission, opts.baseExecutor.permission),
    );
  };
  const knownFor = (name: string): string[] | undefined => {
    const spawned = opts.spawns?.get(name);
    // Filho só fala com o pai; declarado só fala com declarados + filhos próprios.
    if (spawned !== undefined) return [spawned.parent_agent_id];
    const declared = opts.registry.listAgentNames?.();
    const ownChildren = opts.spawns?.list()
      .filter((agent) => agent.parent_agent_id === name)
      .map((agent) => agent.agent_id) ?? [];
    if (declared === undefined && ownChildren.length === 0) return undefined;
    return [...new Set([...(declared ?? []), ...ownChildren])];
  };
  /** Fecha subagentes que sobraram ativos ao fim do run (A5). */
  const cleanupSpawns = (reason: string): void => {
    for (const spawned of opts.spawns?.list() ?? []) {
      ensureAgentDestroyed(opts.ledger, opts.audit, opts.run, spawned.agent_id, reason);
    }
  };
  let budgetWarned = false;
  // Aumento aprovado (D-30) vale só para este run; não vaza para o config compartilhado.
  const runBudget = opts.budget === undefined ? undefined : { ...opts.budget };
  /** Aviso B3: antes e depois de cada step (o último step também avisa). */
  const maybeWarnBudget = (agent: string): void => {
    if (runBudget === undefined || budgetWarned) return;
    const status = budgetStatus(runBudget, opts.ledger);
    if (!status.warning) return;
    budgetWarned = true;
    opts.audit.append({ run: opts.run, agent, tipo: "budget.warning", payload: budgetWarningPayload(status) });
  };
  let ceilingRecorded = false;
  /** Teto físico também é reavaliado após o uso (último step não escapa, B10). */
  const checkCeiling = (agent: string): void => {
    if (runBudget?.hardCeilingUsd === undefined || ceilingRecorded) return;
    const status = budgetStatus(runBudget, opts.ledger);
    if (status.spentUsd === null) {
      ceilingRecorded = true;
      opts.audit.append({ run: opts.run, agent, tipo: "budget.exceeded",
        payload: { scope: status.scope, spentUsd: status.spentUsd, limitUsd: status.limitUsd, reason: "unknown_price" } });
      opts.ledger.recordBudgetExceeded({ run: opts.run, agent, exceeded_choice: "stop" });
      throw new BudgetExceededError("unknown_price", status);
    }
    if (!status.ceilingHit) return;
    ceilingRecorded = true;
    opts.audit.append({ run: opts.run, agent, tipo: "budget.ceiling_hit",
      payload: { scope: status.scope, spentUsd: status.spentUsd, hardCeilingUsd: runBudget.hardCeilingUsd } });
    opts.ledger.recordCeilingHit({ run: opts.run, agent, ceiling_hit: true });
    throw new BudgetExceededError("ceiling", status);
  };
  /**
   * L5 (#135): checkpoint do agente que executou o step, uma vez, na fração do
   * limite dele ou do gasto do escopo. Persistência é best-effort: falha de
   * I/O/encoding vira `loop.checkpoint_error` e o run continua (o handoff já
   * recebido não pode ser queimado por um checkpoint).
   */
  const recordCheckpoint = (response: CompletionResponse, agent: string, turn: number, limit: number): void => {
    if (opts.checkpointAt === undefined || checkpointedAgents.has(agent)) return;
    const scope = runBudget === undefined ? undefined : budgetStatus(runBudget, opts.ledger);
    const limitUsd = runBudget?.limitUsd ?? runBudget?.hardCeilingUsd ?? undefined;
    const stepDue = stepCheckpointDue(turn, limit, opts.checkpointAt);
    const budgetDue = limitUsd !== undefined && scope?.spentUsd !== null && scope?.spentUsd !== undefined
      && budgetCheckpointDue(scope.spentUsd, limitUsd, opts.checkpointAt);
    if (!stepDue && !budgetDue) return;
    checkpointedAgents.add(agent);
    try {
      const checkpoint = buildCheckpoint({
        // nunca o prompt cru: só taskHash (o prompt do usuário não é persistido)
        summary: response.content.trim() === ""
          ? (opts.taskHash === undefined ? "[task not recorded]" : `task #${opts.taskHash}`)
          : response.content,
        changedFiles: touchedFiles,
        nextStep: `continue from step ${step + 1}`,
      }, opts.cwd);
      saveCheckpoint(checkpoint, checkpointPath(opts.cwd, opts.run, agent));
      opts.audit.append({ run: opts.run, agent, tipo: "loop.checkpoint",
        payload: { step, trigger: stepDue ? "steps" : "budget" } });
    } catch (error) {
      opts.audit.append({ run: opts.run, agent, tipo: "loop.checkpoint_error",
        payload: { step, code: checkpointErrorCode(error) } });
    }
  };
  /** L6 (#135): N segmentos iguais do agente disparam a pausa; sem continuar, para seguro. */
  const recordNoProgress = async (agent: string, stepTouched: string[], toolErrors: number): Promise<void> => {
    if (opts.noProgressSegments === undefined) return;
    let tracker = progressByAgent.get(agent);
    if (tracker === undefined) {
      tracker = new ProgressTracker(opts.noProgressSegments);
      progressByAgent.set(agent, tracker);
    }
    const segment = segmentHash(stepTouched, toolErrors);
    if (!tracker.record(segment)) return;
    opts.audit.append({ run: opts.run, agent, tipo: "loop.no_progress",
      payload: { step, segments: opts.noProgressSegments } });
    const selection = escalator.on ? callByAgent.get(agent) : undefined;
    if (selection !== undefined) {
      const jumped = escalator.jump(agent, escalationBase, segment);
      if (jumped !== undefined) {
        callByAgent.set(agent, { ...selection, lvl: jumped });
        tracker.reset();
        return;
      }
    }
    const proceed = opts.onNoProgress === undefined
      ? false
      : await opts.onNoProgress({ run: opts.run, agent, step, segments: opts.noProgressSegments });
    if (!proceed) throw new NoProgressError(opts.noProgressSegments, step);
    tracker.reset();
  };
  const handoffDeps = { ledger: opts.ledger, audit: opts.audit, run: opts.run, cwd: opts.cwd };
  /** Ack do receptor com timeout (F-24): hook de teste ou o ciclo padrão do ledger. */
  const ackWithTimeout = (h: { handoff_id: string; artifact: HandoffArtifactV1 }, receiver: string) =>
    awaitAck(() => (opts.ackHandoff !== undefined ? opts.ackHandoff(h.artifact, receiver) : ackHandoff(handoffDeps, h.handoff_id, receiver)), ackTimeoutMs);
  const ackTimeoutError = (h: { handoff_id: string; artifact: HandoffArtifactV1 }) => {
    recordHandoffEvent("handoff.ack_timeout", handoffDeps, h.artifact, h.artifact.from, { reason: `without ack in ${ackTimeoutMs}ms` });
    return new HandoffError("handoff_ack_timeout", `handoff ${h.handoff_id} without ack in ${ackTimeoutMs}ms`, { hexIdentifiers: true });
  };

  const tracer = opts.tracer;
  const rootSpan = tracer?.start("run", {
    agent: redactSecrets(opts.entryAgent),
    model: `${currentModel.provider}/${currentModel.id}`,
    run: redactSecrets(opts.run),
    multi: true,
  });
  /** Uso do resumo de compactação entra no ledger/custo (mesma identidade efetiva). */
  const recordAuxUsage = (response: CompletionResponse, model: ModelEntry, agent: string): void => {
    const identity = effectiveIdentityFor(opts.resolveIdentity, response, model, opts.credentialRef, opts.quotaDomain);
    opts.ledger.record({
      run: opts.run,
      agent,
      provider: identity.provider,
      model: identity.model,
      ...(identity.credentialRef === undefined ? {} : { credentialRef: identity.credentialRef }),
      quotaDomain: identity.quotaDomain,
      tokensIn: response.usage.inputTokens,
      tokensOut: response.usage.outputTokens,
    }, identity.price);
  };

  let failed = false;
  try {
    // Varredura de retomada (F-24): pendências do run no ledger do cwd corrente
    const resume = scanHandoffs(opts.ledger, opts.run).at(-1);
    if (resume !== undefined && resume.state === "failed") {
      // Falho permanente: reporta e não reexecuta (I-19). HandoffError (D-18)
      // preserva o ID interno; o reason é redigido normalmente ANTES de juntar.
      const reason = resume.reason === undefined ? "" : `: ${redactSecrets(resume.reason)}`;
      throw new HandoffError(
        "handoff_mismatch",
        `handoff ${resume.handoff_id} failed permanently and will not be re-executed${reason}`,
        { hexIdentifiers: true },
      );
    }
    if (resume !== undefined && resume.state === "pending") {
      const pending = resume;
      const toAgent = resolveAgent(pending.artifact.to);
      if (toAgent === undefined) throw new HandoffError("handoff_target_not_found", `destination agent "${pending.artifact.to}" not found in the configuration`);
      const toModel = modelFor(toAgent); // profile resolvido antes da retomada (F-29)
      await approveHandoff(currentModel, currentAgent, toModel, toAgent);
      saveAgentState(currentAgentName);
      currentModel = toModel;
      currentAgentName = pending.artifact.to;
      currentAgent = toAgent;
      currentMaxSteps = currentAgent.maxSteps ?? opts.baseMaxSteps;
      currentSystemPrompt = agentPromptOf(currentAgent.systemPrompt) ?? opts.baseSystemPrompt;
      currentTools = currentAgent.tools ? new Set(currentAgent.tools) : new Set();
      if (opts.spawns?.get(currentAgentName) !== undefined) currentTools.delete("spawn_agent");
      // #805: no grandchild — `subagent` is stripped on resume too (ADR-0008 amendment, I-01).
      currentTools.delete("subagent");
      // Teto de escopo na retomada = máximo do baseExecutor (I-02)
      // currentCeiling não muda — já é o máximo do baseExecutor
      // #551 (A9): só o escopo declarado cruza a fronteira — na 1ª visita de
      // qualquer agent (declarado ou spawned) o histórico do emissor não vai;
      // em visita de volta, o próprio estado salvo do agent é restaurado.
      if (!restoreAgentState(currentAgentName)) messages.length = 0;
      if (messages.length === 0) {
        messages.push({ role: "system", content: currentSystemPrompt ?? DEFAULT_SYSTEM_PROMPT });
      } else {
        messages[0] = { role: "system", content: currentSystemPrompt ?? DEFAULT_SYSTEM_PROMPT };
      }
      // Verifier de identidade na retomada (F-26): o receptor começa em source_step+1
      verifyHandoffIdentity(
        { run: redactSecrets(opts.run), from: pending.artifact.from, to: redactSecrets(currentAgentName),
          taskHash: taskHash(pending.artifact.task, pending.artifact.objective), source_step: pending.artifact.source_step + 1 },
        pending.artifact,
      );
      // Receptor retomado confirma no início: lê, valida e grava received (F-24)
      if (await ackWithTimeout(pending, currentAgentName) === "timeout") throw ackTimeoutError(pending);
      opts.audit.append({ run: opts.run, agent: currentAgentName, tipo: "handoff.received", payload: { handoff_id: pending.handoff_id, artifact: pending.artifact } });
      activeHandoff = pending;
      const resumo = resumeDetail(opts.ledger, pending.artifact);
      messages.push({ role: "system", content: `[System: handoff ${pending.handoff_id} to "${pending.artifact.to}": ${JSON.stringify(pending.artifact)}]${resumo}` });
      ensureAgentDestroyed(opts.ledger, opts.audit, opts.run, pending.artifact.from, "handoff");
      ensureAgentCreated(opts.ledger, opts.audit, opts.run, currentAgentName, currentModel.id, identityOf(currentModel), currentAgent.profile, pending.artifact.from, opts.maxConcurrent);
    }
    ensureAgentCreated(opts.ledger, opts.audit, opts.run, currentAgentName, currentModel.id, identityOf(currentModel), currentAgent.profile, undefined, opts.maxConcurrent);
    // #602: a declared rule fires after the entry agent's slot exists, so the
    // account count already includes the parent and the cap cannot be bypassed.
    opts.declarativeSpawn?.();
    agentsUsed.push(currentAgentName);

    let effectiveBaseMaxSteps = opts.baseMaxSteps;
    let baseBudgetCut = false;
    while (step < effectiveBaseMaxSteps) {
      throwIfAborted(opts.signal); // safe point: no step starts after cancellation (F-06)
      // Verificar limite do agent atual
      if (agentSteps >= currentMaxSteps) {
        tracer?.end(rootSpan, { status: "error", "error.class": "MaxRoundsError" });
        throw new MaxRoundsError(currentMaxSteps, agentSteps, currentAgentName);
      }

      step++;
      agentSteps++;
      // O step pertence ao agente que o começou: handoff no meio troca o ativo,
      // mas checkpoint e não-progresso continuam sendo do emissor.
      const stepAgent = currentAgentName;
      const stepAgentLimit = currentMaxSteps;
      const stepAgentTurn = agentSteps;

      // Quota (F6-3): bloqueia a chamada antes de gastar
      assertWithinQuota(opts.ledger, opts.quotaLimits ?? {}, opts.quotaDomain);
      // Budget (B3): avisa uma vez ao cruzar warnAt
      maybeWarnBudget(currentAgentName);
      // Budget (B4/B9): reserva a cadeia e checa o teto antes da chamada
      const reserveUsd = opts.budget === undefined ? 0 : (opts.budgetReserve?.(currentModel, currentAgent.profile) ?? 0);
      // Team (F7-5): orçamentos por janela (#552) e quota do agent corrente (antes da
      // reserva para não deixar reserva órfã em erro de time).
      if (opts.teamLimits !== undefined) {
        assertBudgetWindows(opts.ledger, opts.teamLimits, opts.run);
      }
      if (opts.teamLimits?.agentQuotas !== undefined) {
        assertAgentQuota(opts.ledger, opts.teamLimits.agentQuotas, currentAgentName);
      }
      if (opts.budget !== undefined) {
        const choice = await enforceBudget({
          budget: runBudget ?? opts.budget, ledger: opts.ledger, run: opts.run, agent: currentAgentName, audit: opts.audit,
          reserveUsd,
          ...(opts.budgetDecide === undefined ? {} : { decide: opts.budgetDecide }),
        });
        if (choice === "lower_effort") {
          const lowered = Math.min(effectiveBaseMaxSteps, step + Math.max(1, Math.floor((effectiveBaseMaxSteps - step) / 2)));
          if (lowered < effectiveBaseMaxSteps) {
            effectiveBaseMaxSteps = lowered;
            baseBudgetCut = true;
          }
        }
      }
      const releaseReserve = (): void => {
        if (opts.budget !== undefined && reserveUsd > 0) {
          opts.ledger.recordBudgetReleased({ run: opts.run, agent: currentAgentName, released: reserveUsd });
        }
      };
      // Per-agent round signal (#508/#600): the active agent's round orders the events.
      turnEvents.roundStart(agentSteps);

      // Atualizar executor com tools do agent atual
      const executor = new ToolExecutor({
        tools: opts.baseExecutor.allTools,
        allow: [...currentTools],
        ceiling: [...currentCeiling],
        audit: opts.audit,
        permissionMode: opts.baseExecutor.permissionMode,
        approvalTimeoutMs: opts.baseExecutor.approvalTimeoutMs,
        grants: opts.baseExecutor.permissionGrants,
        permission: mostRestrictive(opts.baseExecutor.permission, currentAgent.permission ?? "full"),
        ...(opts.baseExecutor.toolApprover === undefined ? {} : { approveTool: opts.baseExecutor.toolApprover }),
      });

      const stepSpan = tracer?.start("step", { step, agent: redactSecrets(currentAgentName) }, rootSpan);
      const providerSpan = tracer?.start(
        "provider.complete",
        { model: currentModel.id, provider: currentModel.provider },
        stepSpan ?? rootSpan,
      );
      // Wrappers atribuem swap.* ao agente que está executando (F-19/I-04)
      if (opts.activeAgent !== undefined) opts.activeAgent.name = currentAgentName;
      const stepCall = callFor(currentAgentName, currentModel);
      // Identidade congelada no step: o resumo em background não pode usar o
      // provider/model de um handoff posterior (CMP-9).
      const stepProvider = opts.providerFor?.(currentModel, currentAgent.profile, currentAgent.modelRouting) ?? opts.provider;
      const stepModel = currentModel;
      const stepAgentName = currentAgentName;
      const stepProfile = currentAgent.profile;
      const response = await completeWithCompaction(messages, {
        ledger: opts.ledger,
        audit: opts.audit,
        run: opts.run,
        agent: () => currentAgentName,
        window: () => currentModel.context,
        provider: () => currentModel.provider,
        model: () => currentModel.id,
        compaction: opts.compaction ?? DEFAULT_COMPACTION_CONFIG,
        background: compactionBackground,
        ...(opts.signal === undefined ? {} : { signal: opts.signal }),
        complete: (current) => stepProvider.complete({
          model: stepModel.id,
          messages: safePrompt(current),
          tools: executor.defs(),
          ...(stepProfile === undefined ? {} : { profile: stepProfile }),
          ...(stepCall === undefined ? {} : { call: stepCall }),
          ...(opts.onToken === undefined ? {} : { onToken: opts.onToken }),
          // Live reasoning channel (#679): deltas go to the turn stream, never to onToken.
          onReasoningDelta: (delta) => turnEvents.reasoningDelta(delta),
          // Live answer channel (#729): one renderer for the streaming answer.
          onAnswerDelta: (delta) => turnEvents.answerDelta(delta),
        }, opts.signal),
        summarize: (input, signal) => {
          const compactionConfig = opts.compaction ?? DEFAULT_COMPACTION_CONFIG;
          const target = summaryTarget(
            compactionConfig,
            { provider: stepProvider, model: stepModel },
            (ref) => opts.registry.get?.(ref),
            opts.providerFor,
          );
          return target.provider.complete({
            model: target.model.id,
            messages: safePrompt(input),
            tools: undefined,
            purpose: "cheap",
            ...(stepProfile === undefined ? {} : { profile: stepProfile }),
          }, signal ?? opts.signal).then((summary) => {
            recordAuxUsage(summary, target.model, stepAgentName);
            return summary.content;
          });
        },
        onCompacted: () => saveAgentState(currentAgentName),
      }).catch((error) => {
        releaseReserve();
        throw error;
      });
      tracer?.end(providerSpan, {
        "tokens.in": response.usage.inputTokens,
        "tokens.out": response.usage.outputTokens,
      });
      turnUsage.inputTokens += response.usage.inputTokens;
      turnUsage.outputTokens += response.usage.outputTokens;
      // Runtime-only reasoning (#600): observed here, never stored on a message.
      if (response.reasoning !== undefined) turnEvents.reasoning(response.reasoning);

      const identity = effectiveIdentityFor(
        opts.resolveIdentity, response, currentModel, opts.credentialRef, opts.quotaDomain,
      );
      // PL-7 (#668): collect the effective safe identity only after the primary
      // response completed; auxiliary calls (judge/compaction) and spawned
      // children never enter this set.
      const servedRef = safeServedIdentity(identity.provider, identity.model, opts.servedCatalog);
      if (servedRef !== undefined) servedModels.add(servedRef);
      const usage = opts.ledger.record(
        {
          run: opts.run,
          agent: currentAgentName,
          provider: identity.provider, // C6/F-31d: effective provider, not the wrapper
          model: identity.model,
          credentialRef: identity.credentialRef,
          quotaDomain: identity.quotaDomain,
          ...(currentAgent.profile === undefined ? {} : { profile: currentAgent.profile }),
          ...(response.fallbacks === undefined || response.fallbacks.length === 0
            ? {}
            : { fallbacks: response.fallbacks }),
          tokensIn: response.usage.inputTokens,
          tokensOut: response.usage.outputTokens,
          callHashes: hashToolCalls(response.toolCalls),
          ...callUsageFields(response.call),
        },
        identity.price,
      );
      if (opts.budget !== undefined && reserveUsd > 0) {
        opts.ledger.recordBudgetReleased({ run: opts.run, agent: currentAgentName, released: reserveUsd,
          ...(usage.costUsd === null ? {} : { actual_cost: usage.costUsd }) });
      }
      maybeWarnBudget(currentAgentName);
      checkCeiling(currentAgentName);

      if (response.toolCalls.length === 0) {
        recordCheckpoint(response, stepAgent, stepAgentTurn, stepAgentLimit);
        opts.ledger.recordState(opts.run, "completed", { agent: currentAgentName });
        ensureAgentDestroyed(opts.ledger, opts.audit, opts.run, currentAgentName, "completed");
        cleanupSpawns("completed");
        tracer?.end(stepSpan, { "tool.calls": 0 });
        tracer?.end(rootSpan, { status: "ok", steps: step });
        turnEvents.turnEnd("done", turnUsage);
        return { final: response.content, steps: step, agentsUsed: agentsUsed.map((value) => redactSecrets(value)), servedModels: [...servedModels] };
      }

      messages.push({
        role: "assistant",
        content: response.content,
        toolCalls: response.toolCalls,
      });

      let handoffTriggered = false;
      let toolErrors = 0;
      const stepTouched: string[] = [];
      for (const [callIndex, call] of response.toolCalls.entries()) {
        throwIfAborted(opts.signal); // safe point: no new tool after cancellation (I-16)
        const known = knownFor(currentAgentName);
        assertKnownTarget(call, known);
        const toolSpan = tracer?.start(
          "tool.exec",
          { tool: call.name, agent: redactSecrets(currentAgentName) },
          stepSpan ?? rootSpan,
        );
        const result = await executor.run(
          {
            cwd: opts.cwd,
            run: opts.run,
            agent: currentAgentName,
            step,
            journal,
            ...(known === undefined ? {} : { knownAgents: known }),
            allow: [...currentTools],
            maxSteps: currentMaxSteps,
            outputLimitTokens: effectiveOutputCap(opts.outputLimit, currentModel.context),
            onToolEvent: toolObserver(turnEvents),
            ...(opts.env === undefined ? {} : { env: opts.env }),
            ...(opts.protectedPaths === undefined ? {} : { protectedPaths: opts.protectedPaths }),
            ...(opts.secretEnvNames === undefined ? {} : { secretEnvNames: opts.secretEnvNames }),
            ...(opts.allowCritical === undefined && opts.allowSensitive === undefined ? {} : { allowCritical: opts.allowCritical, allowSensitive: opts.allowSensitive }),
            ...(opts.approvalScope === undefined ? {} : { approvalScope: opts.approvalScope }),
          },
          call,
        );
        tracer?.end(toolSpan, { isError: result.isError === true });
        messages.push({ role: "tool", content: redactSecrets(result.output), toolCallId: call.id });

        // L6 (#135): sinal do segmento = arquivos tocados pelas tools + erros
        if (result.isError === true) toolErrors++;
        const touched = toolCallPath(call.arguments);
        if (touched !== undefined) {
          stepTouched.push(touched);
          touchedFiles.push(touched);
        }

        const handoff = call.name === "handoff" ? isHandoffResult(result.output) : null;
        if (handoff) {
          const toAgent = resolveAgent(handoff.to);
          if (toAgent === undefined) throw new HandoffError("handoff_target_not_found",
            `destination agent "${handoff.to}" not found in the configuration`);
          const toModel = modelFor(toAgent); // profile do receptor resolvido ANTES do swap (F-29)
          // #773 (spec §5): refusal guards run before ANY handoff side effect — no
          // artifact, no emitter destruction — while children are active/paused,
          // a paused checkpoint is missing, the receiver account/scope preflight
          // fails, or a close already timed out. Paused checkpoints never transfer.
          const receiverIdentity = identityOf(toModel);
          const preflightOk = accountHasCapacity(
            opts.ledger,
            accountRefOf({
              provider: receiverIdentity.provider,
              ...(receiverIdentity.credentialRef === undefined ? {} : { credentialRef: receiverIdentity.credentialRef }),
            }),
            { run: opts.run, agent_id: handoff.to },
            opts.maxConcurrent ?? DEFAULT_MAX_PER_ACCOUNT,
          );
          const refusal = firstHandoffRefusal(opts.subagents, preflightOk);
          if (refusal !== undefined) {
            messages[messages.length - 1] = {
              role: "tool",
              content: xmlSafeJson({ isError: true, code: refusal, status: "failed", truncated: false, error: `handoff refused: ${refusal}` }),
              toolCallId: call.id,
            };
            toolErrors++;
            opts.audit.append({ run: opts.run, agent: currentAgentName, tipo: "handoff.refused", payload: { to: redactSecrets(handoff.to), code: refusal } });
            continue;
          }
          await approveHandoff(currentModel, currentAgent, toModel, toAgent);
          // Compactação estruturada (F-25): nível compacto + source_refs do ledger
          const compacted = compactDraft(handoff.draft);
          const bounds = opts.ledger.seqBoundsOfRun(opts.run);
          const entry = recordHandoffEvent("handoff.created", handoffDeps, buildHandoffArtifact({
            run: opts.run, from: currentAgentName, to: handoff.to, sourceStep: step, draft: compacted.draft,
            budgetSpent: budgetSpent(opts.ledger, opts.run),
            sourceRefs: { ledger_id: opts.ledger.id(), seq_start: bounds?.start ?? 1, seq_end: bounds?.end ?? 1 },
            ...(handoff.artifacts === undefined ? {} : { artifacts: digestArtifacts(opts.cwd, handoff.artifacts) }),
            compaction: compacted.compaction,
            ...(compacted.truncated ? { truncation: { truncated: true, originalTokens: compacted.originalTokens, returnedTokens: compacted.returnedTokens } } : {}),
            ...(currentAgent.profile === undefined ? {} : { fromProfile: currentAgent.profile }),
            ...(toAgent.profile === undefined ? {} : { toProfile: toAgent.profile }),
          }), currentAgentName);
          // CAS (F-26, I-18): created já recebido em outro processo → devolve o existente, sem reexecutar
          if (scanHandoffs(opts.ledger, opts.run).find((h) => h.handoff_id === entry.handoff_id)?.state === "completed") continue;
          const emitterName = currentAgentName;
          // Respostas das tools puladas ficam no histórico do EMISSOR, antes do save.
          for (const rest of response.toolCalls.slice(callIndex + 1)) messages.push({ role: "tool", content: JSON.stringify({ skipped: "handoff" }), toolCallId: rest.id });
          // Teto de escopo permanece o máximo do baseExecutor (I-02: teto do sistema)
          // currentCeiling não muda — já é o máximo do baseExecutor
          saveAgentState(emitterName);
          if (handoff.to !== currentAgentName) agentSteps = 0;
          currentModel = toModel;
          currentAgentName = handoff.to;
          currentAgent = toAgent;
          currentMaxSteps = currentAgent.maxSteps ?? opts.baseMaxSteps;
          currentSystemPrompt = agentPromptOf(currentAgent.systemPrompt) ?? opts.baseSystemPrompt;
          currentTools = currentAgent.tools ? new Set(currentAgent.tools) : new Set();
          if (opts.spawns?.get(currentAgentName) !== undefined) currentTools.delete("spawn_agent");
          // #805: no grandchild — the handoff target never advertises `subagent` (ADR-0008 amendment, I-01).
          currentTools.delete("subagent");
          // #551 (A9): só o escopo declarado cruza a fronteira — na 1ª visita
          // de qualquer agent (declarado ou spawned) o histórico do emissor
          // não vai; em visita de volta, o estado salvo do próprio agent volta.
          if (!restoreAgentState(currentAgentName)) messages.length = 0;
          // O system prompt é sempre o do agente que vai executar (inclusive 1ª visita).
          if (messages.length === 0) {
            messages.push({ role: "system", content: currentSystemPrompt ?? DEFAULT_SYSTEM_PROMPT });
          } else {
            messages[0] = { role: "system", content: currentSystemPrompt ?? DEFAULT_SYSTEM_PROMPT };
          }
          // Self-handoff mantém o mesmo agente ativo: sem destroyed/created (F-22)
          if (handoff.to !== emitterName) {
            ensureAgentDestroyed(opts.ledger, opts.audit, opts.run, emitterName, "handoff");
            ensureAgentCreated(opts.ledger, opts.audit, opts.run, currentAgentName, currentModel.id, identityOf(currentModel), currentAgent.profile, emitterName, opts.maxConcurrent);
          }
          agentsUsed.push(currentAgentName);
          opts.audit.append({ run: opts.run, agent: entry.artifact.from, tipo: "agent.switch",
            payload: { from: entry.artifact.from, to: entry.artifact.to, handoff_id: entry.handoff_id } });
          // Verifier de identidade na recepção (F-26): run|from|to|taskHash; source_step ±1
          verifyHandoffIdentity(
            { run: redactSecrets(opts.run), from: redactSecrets(emitterName), to: redactSecrets(currentAgentName),
              taskHash: taskHash(redactSecrets(handoff.draft.task), redactSecrets(handoff.draft.objective)), source_step: step },
            entry.artifact,
          );
          if (await ackWithTimeout(entry, currentAgentName) === "timeout") throw ackTimeoutError(entry);
          opts.audit.append({ run: opts.run, agent: currentAgentName, tipo: "handoff.received", payload: { handoff_id: entry.handoff_id, artifact: entry.artifact } });
          activeHandoff = entry;
          messages.push({ role: "system", content: `[System: handoff ${entry.handoff_id} to "${entry.artifact.to}": ${JSON.stringify(entry.artifact)}]${resumeDetail(opts.ledger, entry.artifact)}` });
          handoffTriggered = true;
          break; // stops the execution of the other tools of this step
        }
    }

    // Checkpoint do step executado (já inclui os arquivos das tools) e L6 do
    // emissor antes do continue: a troca de agente não apaga o segmento.
    recordCheckpoint(response, stepAgent, stepAgentTurn, stepAgentLimit);
    await recordNoProgress(stepAgent, stepTouched, toolErrors);

    if (handoffTriggered) {
      tracer?.end(stepSpan, { handoff: redactSecrets(currentAgentName) });
      messages.push({ role: "system", content: `[System: control transferred to agent "${redactSecrets(currentAgentName)}"]` });
      continue; // next step with a new agent
    }
    tracer?.end(stepSpan);
    }

    tracer?.end(rootSpan, { status: "max_rounds" });
    throw new MaxRoundsError(effectiveBaseMaxSteps, step, undefined, baseBudgetCut);
  } catch (error) {
    failed = true;
    // Falha pós-ack é terminal para o handoff: grava handoff.failed (F-24, I-19).
    // Cancelamento (F-06) NÃO grava failed: o artefato permanece no ledger para auditoria;
    // a retomada determinística do passo do receptor é S-14 (#131).
    if (
      activeHandoff !== undefined &&
      !(error instanceof HandoffError && error.code === "handoff_ack_timeout") &&
      // Negação de troca, corte de budget ou pausa de compactação não são falha
      // do handoff já recebido: o estado interrupted permite retomar e
      // re-perguntar/retentar (I-08/I-17/I-19, CMP-6).
      !(error instanceof SwapDeniedError) &&
      !(error instanceof BudgetExceededError) &&
      !(error instanceof CompactionPausedError) &&
      // Pausa por não-progresso também não é falha do handoff: a retomada
      // pelo ledger continua possível (I-19).
      !(error instanceof NoProgressError) &&
      !isAbortError(error, opts.signal)
    ) {
      recordHandoffEvent("handoff.failed", handoffDeps, activeHandoff.artifact, currentAgentName, {
        reason: error instanceof Error ? error.name : String(error),
      });
    }
    const reason = interruptReason(error, opts.signal);
    try {
      opts.ledger.recordState(opts.run, "interrupted", {
        agent: currentAgentName,
        reason,
      });
    } finally {
      releaseOnFailure(opts.ledger, opts.audit, opts.run, currentAgentName, lockReason(error, opts.signal));
      cleanupSpawns(lockReason(error, opts.signal));
    }
    if (rootSpan !== undefined) {
      tracer?.end(rootSpan, {
        status: "error",
        "error.class": interruptReason(error, opts.signal),
      });
    }
    turnEvents.turnEnd(isAbortError(error, opts.signal) ? "cancelled" : "failed", turnUsage);
    throw error;
  } finally {
    await compactionBackground.close();
    // O resumo em background grava usage no ledger; reavalia o teto depois de
    // drenar. Se o corpo já falhou, preserva o erro terminal (I-04): o ceiling
    // continua auditado, mas não sobrescreve a causa real da parada.
    try {
      checkCeiling(currentAgentName);
    } catch (error) {
      if (!failed) throw error;
    }
  }
}

