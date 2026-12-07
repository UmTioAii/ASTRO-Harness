/**
 * Process-local `subagent` runtime (#696/#703/#708, Tasks 2-4 of #680; spec §4/§5).
 * Parent epochs own stable child records and atomic reservations; each child
 * coordinator owns serial runs, resume state, generation results and waiters.
 * The tool stays unregistered and only sanitized hash-only metadata is audited.
 */
import { randomUUID } from "node:crypto";
import type { Auditor } from "../audit";
import { redactSecrets } from "../sanitize-external";
import { ChildCoordinator, CoordinatorAdmissionError, type CoordinatorHost, type GenerationHandle, type GenerationStart } from "./coordinator";
import { createParentInbox, type ParentInbox } from "./delivery";
import { CODE_SET, SETTLED_STATUSES, type CompleteParentExecutionSnapshot, type ParentExecutionSnapshot, type SubagentCallContext, type SubagentErrorCode, type SubagentGenerationScope, type SubagentGenerationUsage, type SubagentHandoffState, type SubagentOperation, type SubagentResult } from "./types";

/** One child generation turn (spec §4/§5). */
export interface ChildTurn {
  final: boolean;
  messages: readonly unknown[];
  checkpoint?: unknown;
  pauseReason?: string;
}

/** Worker handle of one generation; the signature stays unchanged across tasks. */
export interface ChildGeneration {
  run(prompt: string, signal: AbortSignal): Promise<ChildTurn>;
  close(): Promise<void>;
}

/**
 * Generation-owned resources exposed by the Task 7 factory (spec §4): the
 * coordinator threads them as the cumulative `original` scope of the next
 * generation. Optional so fake workers in Tasks 2-4 stay assignable.
 */
export interface OwnedChildGeneration extends ChildGeneration {
  readonly execution?: CompleteParentExecutionSnapshot;
  readonly usage?: SubagentGenerationUsage;
}

/** Immutable process-local resume state (spec §5); the factory never mutates it. */
export type ChildResumeState = Readonly<{ messages: ChildTurn["messages"]; checkpoint?: ChildTurn["checkpoint"] }>;

/** Admission request handed to the generation factory (spec §4). */
export interface OpenGenerationRequest {
  snapshot: ParentExecutionSnapshot;
  /** Owning parent epoch; child approvals key under it (#770/#805, spec §5). */
  parentSessionID: string;
  childSessionID: string;
  generation: number;
  executionRunID: string;
  agentExecutionID: string;
  agent: string;
  description: string;
  promptHash: string;
  signal: AbortSignal;
  resume?: ChildResumeState;
  /** Cumulative original scope of the child lineage; a new generation can only narrow it (spec §3). */
  original?: SubagentGenerationScope;
}

export interface SubagentRuntimeDeps {
  auditor: Auditor;
  /** Root cap with each open parent epoch included (ADR-0037; `agents.maxActive`, default 2). */
  maxActive: number;
  /** Spawn cap of the run (#552; `spawn.maxActive` clamped); released only on rollback. */
  spawnLimit: number;
  /** Bounded close budget (spec §5); expiry audits `close_timeout`. */
  closeTimeoutMs?: number;
  /** Generation factory (Task 7); called once per admission with the admission-lifetime signal. */
  openGeneration(request: OpenGenerationRequest): Promise<ChildGeneration>;
}

export interface ParentSubagentHandle {
  readonly parentSessionID: string;
  /** Process-local Task 4/5 consumer seam; no persistence or public tool registration. */
  readonly inbox: ParentInbox;
  execute(operation: SubagentOperation, context: SubagentCallContext): Promise<SubagentResult>;
  close(): Promise<void>;
  /** Task 9 (#773, spec §5): handoff guard state of this epoch; absent on older fakes. */
  handoffState?(): SubagentHandoffState;
}

export interface SubagentRuntime {
  openParent(parent: { parentSessionID: string; deliver: (outcome: SubagentResult) => void }): ParentSubagentHandle;
  close(): Promise<void>;
}

const DEFAULT_CLOSE_TIMEOUT_MS = 10_000;

/** Refusal before any child identity exists (spec §2): never carries IDs. */
function refusal(code: SubagentErrorCode, error: string): SubagentResult {
  return { isError: true, code, status: "failed", truncated: false, error: redactSecrets(error) };
}

/** Classified refusal used by `openParent` (D-18: never a bare generic error). */
export class SubagentRuntimeRefusedError extends Error {
  readonly code: SubagentErrorCode;
  constructor(code: SubagentErrorCode, message: string) {
    super(message);
    this.name = "SubagentRuntimeRefusedError";
    this.code = code;
  }
}

class AdmissionAborted extends Error {
  readonly code: SubagentErrorCode;
  constructor(code: SubagentErrorCode) {
    super("admission aborted");
    this.name = "AdmissionAborted";
    this.code = code;
  }
}

interface ChildRecord {
  readonly childSessionID: string;
  readonly context: SubagentCallContext;
  readonly coordinator: ChildCoordinator;
}

interface ParentEpoch {
  readonly parentSessionID: string;
  readonly inbox: ParentInbox;
  readonly deliver: (outcome: SubagentResult) => void;
  readonly children: Map<string, ChildRecord>;
  readonly controller: AbortController;
  readonly pending: Set<Promise<unknown>>;
  closed: boolean;
  /** Task 9 (#773): set when the bounded close budget expired (`close_timeout` audited). */
  closeTimedOut: boolean;
  closePromise?: Promise<void>;
}

/** Process-local check-and-reserve and generation resource ownership. */
class Runtime implements SubagentRuntime {
  readonly #deps: SubagentRuntimeDeps;
  readonly #parents = new Map<string, ParentEpoch>();
  readonly #closeController = new AbortController();
  readonly #settledHandles = new WeakSet<GenerationHandle>();
  #rootReserved = 0;
  #spawnReserved = 0;
  #closing = false;
  #closePromise?: Promise<void>;

  constructor(deps: SubagentRuntimeDeps) {
    this.#deps = deps;
  }

  openParent(input: { parentSessionID: string; deliver: (outcome: SubagentResult) => void }): ParentSubagentHandle {
    if (this.#closing) throw new SubagentRuntimeRefusedError("session_missing", "runtime is closing");
    if (this.#parents.has(input.parentSessionID)) throw new SubagentRuntimeRefusedError("invalid_request", "parent epoch ID is already open");
    if (this.#rootReserved >= this.#deps.maxActive) {
      throw new SubagentRuntimeRefusedError("spawn_limit_exceeded", "root cap reached by open epochs");
    }
    this.#rootReserved += 1;
    const epoch: ParentEpoch = {
      parentSessionID: input.parentSessionID,
      inbox: createParentInbox(input.parentSessionID),
      deliver: input.deliver,
      children: new Map(),
      controller: new AbortController(),
      pending: new Set(),
      closed: false,
      closeTimedOut: false,
    };
    this.#parents.set(epoch.parentSessionID, epoch);
    const self = this;
    return {
      parentSessionID: epoch.parentSessionID,
      inbox: epoch.inbox,
      execute(operation, context) {
        const run = self.#execute(epoch, operation, context);
        epoch.pending.add(run);
        return run.finally(() => { epoch.pending.delete(run); });
      },
      close: () => self.#closeParent(epoch),
      handoffState: () => self.#handoffState(epoch),
    };
  }

  /** Task 9 (#773, spec §5): non-settled/paused generations and undelivered notifications block a handoff. */
  #handoffState(epoch: ParentEpoch): SubagentHandoffState {
    let childrenActive = false;
    let checkpointMissing = false;
    for (const record of epoch.children.values()) {
      const blockers = record.coordinator.handoffBlockers();
      childrenActive = childrenActive || blockers.childrenActive;
      checkpointMissing = checkpointMissing || blockers.checkpointMissing;
    }
    if (epoch.inbox.undelivered().length > 0) childrenActive = true;
    return { childrenActive, checkpointMissing, closeTimedOut: epoch.closeTimedOut };
  }

  async #execute(parent: ParentEpoch, operation: SubagentOperation, context: SubagentCallContext): Promise<SubagentResult> {
    if (this.#closing || parent.closed) return refusal("session_missing", "parent epoch is closed");
    if (!("agent" in operation)) {
      const child = parent.children.get(operation.sessionID);
      if (child === undefined) return this.#missingChild(operation.sessionID);
      if (operation.action === "wait") {
        return child.coordinator.wait(operation.generation, { signal: context.signal, timeoutMs: operation.timeoutMs });
      }
      if (operation.action === "cancel") {
        const outcome = await child.coordinator.cancel(operation.generation);
        return this.#publicOutcome(parent, child.childSessionID, outcome);
      }
      const outcome = await child.coordinator.enqueueOrStart({ ...operation, context });
      return this.#publicOutcome(parent, child.childSessionID, outcome);
    }

    const childSessionID = `sub-${randomUUID()}`;
    const createContext: SubagentCallContext = {
      ...context,
      snapshot: context.snapshot ?? { run: context.run, agent: context.agent, cwd: context.cwd },
    };
    const host: CoordinatorHost = {
      admit: (start) => this.#openGeneration(parent, start),
      settle: (handle, outcome, deliver) => { this.#settleGeneration(parent, handle, outcome, deliver); },
      register: (id, generation, preclaim) => { parent.inbox.register(id, generation, preclaim); },
      update: (id, generation, outcome) => { parent.inbox.update(id, generation, outcome); },
      preclaim: (id, generation) => { parent.inbox.preclaim(id, generation); },
      discard: (id, generation, outcome) => { parent.inbox.discard(id, generation, outcome); },
      markDelivered: (id, generation) => {
        const record = parent.inbox.get(id, generation);
        if (record !== undefined) parent.inbox.delivered(record);
      },
      wait: (id, generation, options) => parent.inbox.wait(id, generation, options.signal, options.timeoutMs),
      audit: (auditContext, tipo, payload) => { this.#audit(auditContext, tipo, { parentSessionID: parent.parentSessionID, ...payload }); },
    };
    const coordinator = new ChildCoordinator({
      childSessionID,
      agent: operation.agent,
      description: operation.description,
      context: createContext,
      host,
    });
    // Register the stable child before admission so timeout/close can address
    // the provisional generation without exposing a provider call after abort.
    parent.children.set(childSessionID, { childSessionID, context: createContext, coordinator });
    const outcome = await coordinator.enqueueOrStart({ ...operation, context: createContext });
    if (outcome.isError && outcome.sessionID === undefined) parent.children.delete(childSessionID);
    return this.#publicOutcome(parent, childSessionID, outcome);
  }

  #publicOutcome(parent: ParentEpoch, sessionID: string, outcome: SubagentResult): SubagentResult {
    // Active foreground timeout is local control metadata, not the child's
    // settled publication. Settled callers share the exact inbox outcome.
    if (outcome.generation === undefined || !SETTLED_STATUSES.has(outcome.status)) return outcome;
    const published = parent.inbox.get(sessionID, outcome.generation)?.outcome;
    // A provisional generation can finish admission before a refused caller's
    // promise continues. Only substitute the matching settled publication.
    if (published === undefined || published.status !== outcome.status
      || published.isError !== outcome.isError || published.code !== outcome.code) return outcome;
    return published;
  }

  #missingChild(sessionID: string): SubagentResult {
    for (const parent of this.#parents.values()) {
      if (parent.children.has(sessionID)) return refusal("ownership_denied", "child belongs to another parent");
    }
    return refusal("session_missing", "child session does not exist");
  }

  async #openGeneration(parent: ParentEpoch, start: GenerationStart): Promise<GenerationHandle> {
    const started = Date.now();
    if (this.#closing || parent.closed) throw new CoordinatorAdmissionError("close_timeout");
    if (this.#rootReserved >= this.#deps.maxActive || this.#spawnReserved >= this.#deps.spawnLimit) {
      this.#audit(start.context, "subagent.refused", {
        parentSessionID: parent.parentSessionID,
        childSessionID: start.childSessionID,
        generation: start.generation,
        code: "spawn_limit_exceeded",
        hash: start.promptHash,
        durationMs: Date.now() - started,
      });
      throw new CoordinatorAdmissionError("spawn_limit_exceeded");
    }
    // Atomic process-local root/spawn check-and-reserve (spec §4).
    this.#rootReserved += 1;
    this.#spawnReserved += 1;

    const cleanups = new Set<() => void>();
    let abortCode: SubagentErrorCode = "foreground_timeout";
    const link = (source: AbortSignal): void => {
      const fire = (): void => { abortCode = "close_timeout"; start.controller.abort(); };
      if (source.aborted) fire();
      else {
        source.addEventListener("abort", fire, { once: true });
        cleanups.add(() => source.removeEventListener("abort", fire));
      }
    };
    link(parent.controller.signal);
    link(this.#closeController.signal);
    const detach = (): void => {
      for (const cleanup of cleanups) cleanup();
      cleanups.clear();
    };
    const request: OpenGenerationRequest = {
      snapshot: start.context.snapshot ?? { run: start.context.run, agent: start.context.agent, cwd: start.context.cwd },
      parentSessionID: parent.parentSessionID,
      childSessionID: start.childSessionID,
      generation: start.generation,
      executionRunID: `run-${randomUUID()}`,
      agentExecutionID: randomUUID(),
      agent: start.agent,
      description: start.description,
      promptHash: start.promptHash,
      signal: start.controller.signal,
      ...(start.resume === undefined ? {} : { resume: start.resume }),
      ...(start.original === undefined ? {} : { original: start.original }),
    };
    const aborted = new Promise<never>((_, reject) => {
      const rejectAbort = (): void => { reject(new AdmissionAborted(abortCode)); };
      if (start.controller.signal.aborted) rejectAbort();
      else start.controller.signal.addEventListener("abort", rejectAbort, { once: true });
    });
    let worker: ChildGeneration | undefined;
    let factoryError: unknown;
    let admitted = false;
    const opening = (async (): Promise<ChildGeneration | undefined> => {
      try {
        const generation = await this.#deps.openGeneration(request);
        worker = generation;
        return generation;
      } catch (error) {
        factoryError = error;
        return undefined;
      }
    })();
    try {
      await Promise.race([opening, aborted]);
      if (worker === undefined) {
        if (start.controller.signal.aborted) throw new AdmissionAborted(abortCode);
        throw factoryError ?? new Error("generation factory failed");
      }
      if (this.#closing || parent.closed) abortCode = "close_timeout";
      if (this.#closing || parent.closed || start.controller.signal.aborted) throw new AdmissionAborted(abortCode);
      this.#audit(start.context, "subagent.admitted", {
        parentSessionID: parent.parentSessionID,
        childSessionID: start.childSessionID,
        generation: start.generation,
        executionRunID: request.executionRunID,
        agentExecutionID: request.agentExecutionID,
        agent: start.agent,
        hash: start.promptHash,
        durationMs: Date.now() - started,
      });
      if (this.#closing || parent.closed) abortCode = "close_timeout";
      if (this.#closing || parent.closed || start.controller.signal.aborted) throw new AdmissionAborted(abortCode);
      admitted = true;
      return { start, worker, detach };
    } catch (error) {
      this.#rootReserved -= 1;
      this.#spawnReserved -= 1;
      detach();
      start.controller.abort();
      // A factory refusal with a closed code (unknown_agent, account_locked,
      // spawn_limit_exceeded, ...) keeps its code; anything else is child_failed.
      const rawCode = (error as { code?: unknown } | null | undefined)?.code;
      const code = error instanceof AdmissionAborted ? error.code
        : typeof rawCode === "string" && CODE_SET.has(rawCode) ? (rawCode as SubagentErrorCode)
        : "child_failed";
      this.#audit(start.context, "subagent.refused", {
        parentSessionID: parent.parentSessionID,
        childSessionID: start.childSessionID,
        generation: start.generation,
        code,
        hash: start.promptHash,
        durationMs: Date.now() - started,
      });
      throw new CoordinatorAdmissionError(code);
    } finally {
      void opening.then(async (generation) => {
        if (generation !== undefined && !admitted) {
          try { await generation.close(); } catch { /* best-effort late cleanup */ }
        }
      }).catch(() => {});
    }
  }

  #settleGeneration(parent: ParentEpoch, handle: GenerationHandle | undefined, outcome: SubagentResult, deliver: boolean): void {
    if (handle !== undefined && this.#settledHandles.has(handle)) return;
    if (handle !== undefined) this.#settledHandles.add(handle);
    const sessionID = outcome.sessionID;
    const generation = outcome.generation;
    const publication = sessionID === undefined || generation === undefined
      ? undefined
      : parent.inbox.settle(sessionID, generation, outcome, deliver && !this.#closing && !parent.closed);
    // Arbitration is complete before cleanup, audit or external callbacks can
    // abort a waiter, close the epoch or reenter the coordinator.
    const shouldDeliver = publication?.deliver === true;
    const publishedOutcome = publication?.record.outcome ?? outcome;
    if (handle !== undefined) {
      this.#rootReserved -= 1;
      handle.detach?.();
    }
    const context = handle?.start.context ?? parent.children.get(sessionID ?? "")?.context;
    this.#audit(context ?? { run: "subagent-runtime", agent: "runtime", cwd: "" }, "subagent.settled", {
      parentSessionID: parent.parentSessionID,
      childSessionID: sessionID,
      generation,
      status: publishedOutcome.status,
      // Hash-only prompt reference (#770, spec §6): never the prompt text.
      ...(handle === undefined ? {} : { hash: handle.start.promptHash }),
      ...(publishedOutcome.isError && publishedOutcome.code !== undefined ? { code: publishedOutcome.code } : {}),
    });
    if (shouldDeliver && publication !== undefined && !this.#closing && !parent.closed) {
      try {
        // Handoff is not completed model delivery; Task 5 marks delivered only
        // after its synthetic parent turn succeeds.
        parent.deliver(publication.record.outcome);
      } catch {
        // Observers never control workers; Task 5 owns qualified wake rearm.
        parent.inbox.deferred(publication.record, "wake-failed");
      }
    }
  }

  #audit(context: { run: string; agent: string }, tipo: string, payload: Record<string, unknown>): void {
    try {
      this.#deps.auditor.append({ run: context.run, agent: context.agent, tipo, payload });
    } catch {
      // Audit failure must never crash a worker or an admission (fail-open logging only).
    }
  }

  async #closeParent(epoch: ParentEpoch): Promise<void> {
    if (epoch.closePromise !== undefined) return epoch.closePromise;
    epoch.closed = true;
    epoch.closePromise = (async () => {
      await Promise.resolve();
      epoch.controller.abort();
      const closing = [...epoch.children.values()].map((record) => record.coordinator.close());
      const budget = this.#deps.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finished = await Promise.race([
        Promise.allSettled([...epoch.pending, ...closing]).then(() => true),
        new Promise<boolean>((resolve) => { timer = setTimeout(() => { resolve(false); }, budget); }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
      if (!finished) {
        epoch.closeTimedOut = true;
        this.#audit({ run: "subagent-runtime", agent: "runtime" }, "subagent.close", { parentSessionID: epoch.parentSessionID, code: "close_timeout" });
      }
      epoch.children.clear();
      this.#rootReserved -= 1;
      if (this.#parents.get(epoch.parentSessionID) === epoch) this.#parents.delete(epoch.parentSessionID);
    })();
    return epoch.closePromise;
  }

  async close(): Promise<void> {
    if (this.#closePromise !== undefined) return this.#closePromise;
    this.#closing = true;
    this.#closePromise = (async () => {
      await Promise.resolve();
      this.#closeController.abort();
      await Promise.all([...this.#parents.values()].map((epoch) => this.#closeParent(epoch)));
    })();
    return this.#closePromise;
  }
}

export function createSubagentRuntime(deps: SubagentRuntimeDeps): SubagentRuntime {
  return new Runtime(deps);
}
