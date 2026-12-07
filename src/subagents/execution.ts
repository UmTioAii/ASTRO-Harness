/**
 * Generation-owned resources and cross-process account identity (#733, Task 7
 * of #680; spec §4). Each admitted generation owns its provider, `ToolExecutor`,
 * MCP registry and account lease; the lease is released only by the idempotent
 * generation `close()`. Admission honors the request signal at every suspension
 * point, rolls back on abort/timeout/failure, and audits hash-only metadata (I-03).
 */
import { resolve } from "node:path";
import {
  accountHasCapacity,
  AccountLockedError,
  acquireAgentLock,
  activeLocks,
  moveAgentLock,
  releaseAgentLock,
  type AgentLock,
} from "../agent-lock";
import { swapDelta, type SwapApprover, type SwapRequest } from "../approval";
import { Auditor } from "../audit";
import { spawnConcurrencyCap } from "../concurrency";
import {
  providerAccountRefFor,
  providerCredentialRefFor,
  type AstroConfig,
  type PriceConfig,
  type ProviderConfig,
} from "../core/config";
import { createProvider, BUILTIN_TOOLS } from "../core/app";
import { Registry, type AgentEntry, type ModelEntry } from "../core/registry";
import { runSession, type IdentityResolver, type SessionOptions } from "../core/session";
import { Ledger, type LedgerEntry } from "../ledger";
import { NoProgressError } from "../loop-guard";
import { PermissionPendingError } from "../permissions";
import { MCPRegistry } from "../mcp/registry";
import { loadEffectiveConfig } from "../providers/profiles";
import { DEFAULT_PRIORITY, FallbackProvider, type FallbackChainEntry } from "../providers/fallback-provider";
import type { ChatMessage, Provider } from "../providers/types";
import { assertWithinQuota, type QuotaLimit } from "../quota";
import { redactSecrets } from "../sanitize-external";
import { spawnLimitFromConfig } from "../spawn";
import { ToolExecutor } from "../tools/executor";
import type { Tool } from "../tools/types";
import { resolveSubagentAgent, SubagentCatalogError, type SubagentResolvedAgent } from "./catalog";
import { createSubagentRuntime, type OpenGenerationRequest, type OwnedChildGeneration, type SubagentRuntime } from "./runtime";
import type { CompleteParentExecutionSnapshot, SubagentErrorCode, SubagentGenerationUsage } from "./types";

/** Typed admission failure; `code` is always a closed `SubagentErrorCode`. */
export class SubagentGenerationError extends Error {
  readonly code: SubagentErrorCode;
  constructor(code: SubagentErrorCode, message: string) {
    super(message);
    this.name = "SubagentGenerationError";
    this.code = code;
  }
}

export interface SubagentGenerationFactoryDeps {
  config: AstroConfig;
  registry: Registry;
  ledger: Ledger;
  audit: Auditor;
  env: Record<string, string | undefined>;
  tools: readonly Tool[];
  /** Runs one generation turn; default is the real `runSession`. */
  sessionRunner?: typeof runSession;
  /** Suspension point before the account lease is taken (races/abort tests). */
  beforeAcquire?: (request: OpenGenerationRequest) => unknown;
  /** Suspension point after the lease, before resource assembly (races/abort tests). */
  beforeAssemble?: () => unknown;
  /** Concurrent executions per account (ADR-0037); default from config. */
  maxConcurrent?: number;
  quotaLimits?: Record<string, QuotaLimit>;
  getAgent?: (name: string) => AgentEntry | undefined;
  approveSwap?: SwapApprover;
  [key: string]: unknown;
}

/**
 * Ledger view owned by one generation: stamps every usage entry with the
 * generation `executionRunID`, dedupes late `(executionRunID, ledgerSeq)`
 * entries (spec §4) and accumulates the generation's `costUsd`.
 */
class GenerationLedger extends Ledger {
  readonly #executionRunID: string;
  readonly #usage: SubagentGenerationUsage;
  readonly #recorded = new Map<string, LedgerEntry>();

  constructor(path: string, executionRunID: string, usage: SubagentGenerationUsage) {
    super(path);
    this.#executionRunID = executionRunID;
    this.#usage = usage;
  }

  record(e: Omit<LedgerEntry, "ts" | "costUsd" | "schemaVersion" | "kind">, price?: PriceConfig): LedgerEntry {
    const callerSeq = typeof e.seq === "number" ? e.seq : undefined;
    if (callerSeq !== undefined) {
      const cached = this.#recorded.get(`${this.#executionRunID} ${callerSeq}`);
      if (cached !== undefined) return cached;
      // Late entry: the ledger already holds this (executionRunID, ledgerSeq).
      const existing = this.readAllEntries().find((entry) =>
        (entry as { executionRunID?: unknown }).executionRunID === this.#executionRunID && entry.seq === callerSeq
        && (entry.kind === undefined || entry.kind === "usage")
      );
      if (existing !== undefined) {
        const usageEntry = existing as LedgerEntry;
        this.#recorded.set(`${this.#executionRunID} ${callerSeq}`, usageEntry);
        return usageEntry;
      }
    }
    const stamped = { ...e, executionRunID: this.#executionRunID } as typeof e & { executionRunID: string };
    const entry = super.record(stamped, price);
    if (callerSeq !== undefined) this.#recorded.set(`${this.#executionRunID} ${callerSeq}`, entry);
    this.#recorded.set(`${this.#executionRunID} ${entry.seq}`, entry);
    if (typeof entry.costUsd === "number") this.#usage.costUsd += entry.costUsd;
    return entry;
  }
}

interface AssembledResources {
  provider: Provider;
  executor: ToolExecutor;
  mcp: MCPRegistry;
  ledger: GenerationLedger;
  usage: SubagentGenerationUsage;
}

/** Splits a `provider/id` reference into the swap target shape. */
function swapTarget(ref: string): { provider: string; model?: string } {
  const [provider, ...rest] = ref.split("/");
  return { provider: provider ?? ref, ...(rest.length > 0 ? { model: rest.join("/") } : {}) };
}

export function createSubagentGenerationFactory(
  deps: SubagentGenerationFactoryDeps,
): (request: OpenGenerationRequest) => Promise<OwnedChildGeneration> {
  const quotaLimits = deps.quotaLimits ?? deps.config.quota;
  const maxConcurrent = deps.maxConcurrent ?? spawnConcurrencyCap(deps.config).cap;
  const getAgent = deps.getAgent ?? ((name: string) => deps.registry.getAgent(name));
  const sessionRunner = deps.sessionRunner ?? runSession;
  const toolsByName = new Map(deps.tools.map((tool) => [tool.manifest.name, tool]));

  const resolveIdentity: IdentityResolver = (provider, modelId) => {
    const providerConfig = deps.config.providers[provider];
    if (providerConfig === undefined) return undefined;
    const credentialRef = providerCredentialRefFor(providerConfig);
    const price = deps.registry.get(`${provider}/${modelId}`)?.price;
    return {
      provider,
      model: modelId,
      ...(credentialRef === undefined ? {} : { credentialRef }),
      quotaDomain: providerConfig.quotaDomain ?? "default",
      ...(price === undefined ? {} : { price }),
    };
  };

  /** Per-generation provider; a configured fallback chain moves the held lock account (A7). */
  function buildProvider(request: OpenGenerationRequest, model: ModelEntry, providerConfig: ProviderConfig | undefined): Provider {
    const run = request.executionRunID;
    const agentId = request.agentExecutionID;
    const guarded = (target: ModelEntry): Provider => {
      const setup = createProvider(deps.config, target, deps.env);
      if (quotaLimits === undefined) return setup.provider;
      return {
        complete: (req, signal) => {
          assertWithinQuota(deps.ledger, quotaLimits, setup.quotaDomain);
          return setup.provider.complete(req, signal);
        },
      };
    };
    const fallback = providerConfig?.fallback ?? [];
    if (fallback.length === 0) return guarded(model);
    const credentialRef = providerConfig === undefined ? undefined : providerCredentialRefFor(providerConfig);
    const entries: FallbackChainEntry[] = [
      {
        name: model.provider,
        priority: providerConfig?.priority ?? DEFAULT_PRIORITY,
        ...(credentialRef === undefined ? {} : { credentialRef }),
        ...(providerConfig === undefined ? {} : { accountRef: providerAccountRefFor(model.provider, providerConfig) }),
        create: () => guarded(model),
      },
      ...fallback.map((name): FallbackChainEntry => {
        const destination = deps.config.models.find((entry) => entry.provider === name && entry.id === model.id);
        const fallbackModel: ModelEntry = destination === undefined
          ? { ...model, provider: name }
          : { ...destination, status: destination.status ?? "active" };
        const nameConfig = deps.config.providers[name];
        const nameCredential = nameConfig === undefined ? undefined : providerCredentialRefFor(nameConfig);
        return {
          name,
          priority: nameConfig?.priority ?? DEFAULT_PRIORITY,
          ...(nameCredential === undefined ? {} : { credentialRef: nameCredential }),
          ...(nameConfig === undefined ? {} : { accountRef: providerAccountRefFor(name, nameConfig) }),
          create: () => guarded(fallbackModel),
        };
      }),
    ];
    const self = { run: redactSecrets(run), agent_id: redactSecrets(agentId) };
    return new FallbackProvider({
      providers: entries,
      maxRetries: providerConfig?.maxRetries,
      retryBackoffMs: providerConfig?.retryBackoffMs,
      audit: deps.audit,
      run,
      ...(deps.approveSwap === undefined ? {} : { approveSwap: deps.approveSwap }),
      currentAccount: () => activeLocks(deps.ledger).find((lock) => lock.run === self.run && lock.agent_id === self.agent_id)?.accountRef,
      canUseAccount: (entry) => entry.accountRef === undefined || accountHasCapacity(deps.ledger, entry.accountRef, self, maxConcurrent),
      moveAccount: (entry, reason) => moveAgentLock(deps.ledger, deps.audit, {
        run,
        agent_id: agentId,
        provider: entry.name,
        model: model.id,
        ...(entry.credentialRef === undefined ? {} : { credentialRef: entry.credentialRef }),
        reason,
        maxConcurrent,
      }),
      agentName: () => agentId,
    });
  }

  function assemble(
    request: OpenGenerationRequest,
    resolved: SubagentResolvedAgent,
    model: ModelEntry,
    providerConfig: ProviderConfig | undefined,
    credentialRef: string | undefined,
  ): AssembledResources {
    const execution = resolved.execution;
    const usage: SubagentGenerationUsage = {
      steps: request.original?.usage.steps ?? 0,
      turns: request.original?.usage.turns ?? 0,
      rounds: request.original?.usage.rounds ?? 0,
      costUsd: request.original?.usage.costUsd ?? 0,
    };
    const provider = buildProvider(request, model, providerConfig);
    const childTools = resolved.tools
      .map((name) => toolsByName.get(name))
      .filter((tool): tool is Tool => tool !== undefined);
    const executor = new ToolExecutor({
      tools: childTools,
      allow: [...resolved.tools],
      ceiling: [...resolved.tools],
      audit: deps.audit,
      permissionMode: execution.permissionMode,
      permission: "read-only",
      approvalTimeoutMs: execution.approvalTimeoutMs,
    });
    const mcp = new MCPRegistry({ servers: deps.config.mcpServers ?? {}, env: deps.env });
    const ledger = new GenerationLedger(deps.ledger.path, request.executionRunID, usage);
    return { provider, executor, mcp, ledger, usage };
  }

  async function openGeneration(request: OpenGenerationRequest): Promise<OwnedChildGeneration> {
    const signal = request.signal;
    const abortCode = (): SubagentErrorCode => (signal.reason === "close_timeout" ? "close_timeout" : "foreground_timeout");
    const throwIfAborted = (): void => {
      if (signal.aborted) throw new SubagentGenerationError(abortCode(), "admission aborted");
    };
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => { reject(new SubagentGenerationError(abortCode(), "admission aborted")); };
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });

    let lock: AgentLock | undefined;
    const release = (reason: string): void => {
      if (lock === undefined) return;
      releaseAgentLock(deps.ledger, deps.audit, {
        run: lock.run,
        agent_id: lock.agent_id,
        session_id: lock.session_id,
        reason,
        ...(lock.pid === undefined ? {} : { pid: lock.pid }),
        ...(lock.seq === undefined ? {} : { seq: lock.seq }),
      });
      lock = undefined;
    };
    const auditEvent = (tipo: string, payload: Record<string, unknown>): void => {
      try {
        deps.audit.append({
          run: redactSecrets(request.executionRunID),
          agent: redactSecrets(request.agentExecutionID),
          tipo,
          payload: { childSessionID: request.childSessionID, generation: request.generation, hash: request.promptHash, ...payload },
        });
      } catch { /* audit failure never crashes an admission */ }
    };

    const admission = (async (): Promise<OwnedChildGeneration> => {
      throwIfAborted();
      // Catalog resolution is fail-closed and runs before any lease (spec §4).
      const resolved = resolveSubagentAgent(request.agent, {
        parent: request.snapshot as CompleteParentExecutionSnapshot,
        tools: deps.tools,
        ...(request.original === undefined ? {} : { original: request.original }),
        getAgent,
      });
      const model = deps.registry.resolveModel({
        model: resolved.model,
        ...(resolved.profile === undefined ? {} : { profile: resolved.profile }),
      });
      const providerConfig = deps.config.providers[model.provider];
      const credentialRef = providerConfig === undefined ? undefined : providerCredentialRefFor(providerConfig);
      // A provider/model identity change between generations requires the approveSwap gate (F-19, I-08).
      const originalModel = request.original?.snapshot.model;
      if (originalModel !== undefined && originalModel !== resolved.model) {
        const swapRequest: SwapRequest = {
          run: request.executionRunID,
          agent: request.agent,
          from: swapTarget(originalModel),
          to: swapTarget(resolved.model),
          reason: "subagent identity changed between generations",
          ...swapDelta(deps.registry.get(originalModel), deps.registry.get(resolved.model)),
        };
        const approved = deps.approveSwap === undefined ? false : await deps.approveSwap(swapRequest);
        if (!approved) throw new SubagentGenerationError("child_failed", "identity swap denied");
      }
      // Fail-closed quota check before any lease is taken (F6-3).
      const quotaDomain = providerConfig?.quotaDomain ?? "default";
      if (quotaLimits !== undefined) assertWithinQuota(deps.ledger, quotaLimits, quotaDomain);
      throwIfAborted();
      await deps.beforeAcquire?.(request);
      throwIfAborted();
      // The ledger file lock is the only cross-process execution cap (ADR-0037).
      lock = acquireAgentLock(deps.ledger, deps.audit, {
        run: request.executionRunID,
        agent_id: request.agentExecutionID,
        session_id: request.childSessionID,
        provider: model.provider,
        model: model.id,
        ...(credentialRef === undefined ? {} : { credentialRef }),
        ...(resolved.profile === undefined ? {} : { profile: resolved.profile }),
        reason: "subagent generation",
        maxConcurrent,
      });
      try {
        await deps.beforeAssemble?.();
        throwIfAborted();
        const resources = assemble(request, resolved, model, providerConfig, credentialRef);
        const execution = resolved.execution;
        const usage = resources.usage;
        let closed = false;
        const generation: OwnedChildGeneration = {
          get execution() { return execution; },
          get usage() { return usage; },
          async run(prompt: string, runSignal: AbortSignal) {
            // Read-only copy: the factory never mutates `request.resume` (spec §5).
            const history = request.resume?.messages === undefined
              ? undefined
              : [...request.resume.messages] as ChatMessage[];
            const opts: SessionOptions = {
              run: request.executionRunID,
              agent: request.agentExecutionID,
              ...(credentialRef === undefined ? {} : { credentialRef }),
              quotaDomain,
              cwd: execution.cwd,
              provider: resources.provider,
              model,
              executor: resources.executor,
              ledger: resources.ledger,
              audit: deps.audit,
              maxSteps: execution.maxSteps,
              ...(resolved.systemPrompt === undefined ? {} : { systemPrompt: resolved.systemPrompt }),
              env: deps.env,
              protectedPaths: execution.protectedPaths,
              secretEnvNames: execution.secretEnvNames,
              allowCritical: execution.allowCritical,
              allowSensitive: execution.allowSensitive,
              ...(quotaLimits === undefined ? {} : { quotaLimits }),
              resolveIdentity,
              resolveModel: (ref: string) => deps.registry.get(ref),
              signal: runSignal,
              // Child approvals route under the parent epoch plus this
              // generation (#770/#805, spec §5); the executor keys on it.
              approvalScope: { parentSessionID: request.parentSessionID, childSessionID: request.childSessionID, generation: request.generation },
              history,
              inheritAgentLock: true,
              maxConcurrent,
              taskHash: request.promptHash,
            };
            try {
              const result = await sessionRunner(opts, prompt);
              usage.turns += 1;
              usage.steps += result.steps;
              return { final: true, messages: [...(history ?? []), ...result.messages] };
            } catch (error) {
              if (error instanceof NoProgressError) {
                usage.turns += 1;
                usage.steps += error.step;
                return {
                  final: false,
                  messages: [...(history ?? [])],
                  checkpoint: {
                    executionRunID: request.executionRunID,
                    agentExecutionID: request.agentExecutionID,
                    childSessionID: request.childSessionID,
                    generation: request.generation,
                  },
                  pauseReason: "no_progress",
                };
              }
              // Non-TTY permission pending pauses safely instead of failing
              // indistinctly (#770, spec §4/§5): the closed code is the reason,
              // the slot settles (released) and only an explicit new generation
              // resumes — never an automatic retry.
              if (error instanceof PermissionPendingError) {
                usage.turns += 1;
                return {
                  final: false,
                  messages: [...(history ?? [])],
                  checkpoint: {
                    executionRunID: request.executionRunID,
                    agentExecutionID: request.agentExecutionID,
                    childSessionID: request.childSessionID,
                    generation: request.generation,
                  },
                  pauseReason: error.code,
                };
              }
              throw error;
            }
          },
          async close() {
            if (closed) return;
            closed = true;
            try { resources.mcp.close(); } catch { /* best-effort resource cleanup */ }
            release("generation_closed");
          },
        };
        return generation;
      } catch (error) {
        release("admission_rolled_back");
        throw error;
      }
    })();

    try {
      const generation = await Promise.race([admission, aborted]);
      auditEvent("subagent.generation.admitted", {});
      return generation;
    } catch (error) {
      release("admission_rolled_back");
      const coded = error instanceof SubagentGenerationError
        || error instanceof SubagentCatalogError
        || error instanceof AccountLockedError;
      auditEvent("subagent.generation.refused", { code: coded ? error.code : "child_failed" });
      if (coded) throw error;
      throw new SubagentGenerationError("child_failed", "generation admission failed");
    } finally {
      if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
    }
  }

  return (request: OpenGenerationRequest) => openGeneration(request);
}

export interface SubagentProcessRuntimeOptions {
  configPath: string;
  cwd?: string;
  env: Record<string, string | undefined>;
  provider?: string;
  allowMissingConfig?: boolean;
}

/**
 * Task 10 of #680 (#805, spec §3/§7): the one subagent runtime of a CLI/TUI
 * process — no globals. Every chat session opens its own parent epoch on it, and
 * `agents.maxActive` caps open epochs plus live generations per project. The
 * caller owns the ordered close: `await session.close()` (epoch), then
 * `await runtime.close()`.
 */
export function createSubagentProcessRuntime(opts: SubagentProcessRuntimeOptions): SubagentRuntime {
  const cwd = opts.cwd ?? process.cwd();
  const effective = loadEffectiveConfig(opts.configPath, {
    env: opts.env,
    ...(opts.provider === undefined ? {} : { provider: opts.provider }),
    ...(opts.allowMissingConfig === true ? { allowMissing: true } : {}),
    // The runtime is process infrastructure: a broken credential reference must
    // not keep the chat/TUI from booting; generations fail closed at admission.
    deferReferenceErrors: true,
  });
  const config = effective.config;
  const registry = new Registry(config);
  const audit = new Auditor(resolve(cwd, config.paths.audit));
  const ledger = new Ledger(resolve(cwd, config.paths.ledger));
  return createSubagentRuntime({
    auditor: audit,
    maxActive: config.maxActive ?? 2,
    spawnLimit: spawnLimitFromConfig(config),
    openGeneration: createSubagentGenerationFactory({
      config,
      registry,
      ledger,
      audit,
      env: opts.env,
      tools: BUILTIN_TOOLS,
    }),
  });
}
