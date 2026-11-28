/**
 * Process-local `subagent` runtime (#696, Task 2 of #680; spec §4/§5): parent
 * epochs, tracked admissions, the atomic root/spawn check-and-reserve and the
 * immediate `running` return after reservation/registration/observer install.
 * The generation factory (Task 7) plugs into `SubagentRuntimeDeps.openGeneration`;
 * control operations (Task 3) and the outcome inbox (Task 4) build on the
 * observer registered here. The tool stays unregistered; nothing is persisted
 * beyond the sanitized, hash-only audit trail.
 */
import { createHash, randomUUID } from "node:crypto";
import type { Auditor } from "../audit";
import { redactSecrets } from "../sanitize-external";
import type { ParentExecutionSnapshot, SubagentCallContext, SubagentErrorCode, SubagentOperation, SubagentResult } from "./types";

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

/** Immutable process-local resume state (spec §5); the factory never mutates it. */
export type ChildResumeState = Readonly<{ messages: ChildTurn["messages"]; checkpoint?: ChildTurn["checkpoint"] }>;

/** Admission request handed to the generation factory (spec §4). */
export interface OpenGenerationRequest {
  snapshot: ParentExecutionSnapshot;
  childSessionID: string;
  generation: number;
  executionRunID: string;
  agentExecutionID: string;
  agent: string;
  description: string;
  promptHash: string;
  signal: AbortSignal;
  resume?: ChildResumeState;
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
  execute(operation: SubagentOperation, context: SubagentCallContext): Promise<SubagentResult>;
  close(): Promise<void>;
}

export interface SubagentRuntime {
  openParent(parent: { parentSessionID: string; deliver: (outcome: SubagentResult) => void }): ParentSubagentHandle;
  close(): Promise<void>;
}

const DEFAULT_CLOSE_TIMEOUT_MS = 10_000;
const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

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

/** Aborted admission: the code records which signal won the race. */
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
  readonly generation: number;
  readonly controller: AbortController;
  readonly request: OpenGenerationRequest;
  readonly context: SubagentCallContext;
  readonly worker: ChildGeneration;
  settled: boolean;
  /** Tracked runner/observer so a bounded close awaits it (spec §5). */
  drive?: Promise<void>;
}

interface ParentEpoch {
  readonly parentSessionID: string;
  readonly deliver: (outcome: SubagentResult) => void;
  readonly children: Map<string, ChildRecord>;
  readonly controller: AbortController;
  readonly pending: Set<Promise<unknown>>;
  closed: boolean;
  closePromise?: Promise<void>;
}

/**
 * Process-local runtime. All check-and-reserve steps are synchronous blocks:
 * no interleaving admission can observe a half-made reservation.
 */
class Runtime implements SubagentRuntime {
  readonly #deps: SubagentRuntimeDeps;
  readonly #parents = new Map<string, ParentEpoch>();
  readonly #pending = new Set<Promise<unknown>>();
  readonly #closeController = new AbortController();
  #rootReserved = 0;
  #spawnReserved = 0;
  #closing = false;
  #closePromise?: Promise<void>;

  constructor(deps: SubagentRuntimeDeps) {
    this.#deps = deps;
  }

  openParent(input: { parentSessionID: string; deliver: (outcome: SubagentResult) => void }): ParentSubagentHandle {
    if (this.#closing) throw new SubagentRuntimeRefusedError("session_missing", "runtime is closing");
    if (this.#rootReserved >= this.#deps.maxActive) {
      // An open epoch holds one root slot even while idle (spec §4).
      throw new SubagentRuntimeRefusedError("spawn_limit_exceeded", "root cap reached by open epochs");
    }
    this.#rootReserved += 1;
    const epoch: ParentEpoch = {
      parentSessionID: input.parentSessionID,
      deliver: input.deliver,
      children: new Map(),
      controller: new AbortController(),
      pending: new Set(),
      closed: false,
    };
    this.#parents.set(epoch.parentSessionID, epoch);
    const self = this;
    return {
      parentSessionID: epoch.parentSessionID,
      execute(operation, context) {
        const run = self.#admit(epoch, operation, context);
        epoch.pending.add(run);
        self.#pending.add(run);
        const tracked = run.finally(() => {
          epoch.pending.delete(run);
          self.#pending.delete(run);
        });
        return tracked;
      },
      close: () => self.#closeParent(epoch),
    };
  }

  async #admit(parent: ParentEpoch, operation: SubagentOperation, context: SubagentCallContext): Promise<SubagentResult> {
    if (this.#closing || parent.closed) return refusal("session_missing", "parent epoch is closed");
    // Control and continue belong to the coordinator (Task 3); only create admits here.
    if (!("agent" in operation)) return refusal("invalid_request", "only create is admitted by this runtime");
    const promptHash = sha256(operation.prompt);
    const started = Date.now();
    if (this.#rootReserved >= this.#deps.maxActive || this.#spawnReserved >= this.#deps.spawnLimit) {
      this.#audit(context, "subagent.refused", { parentSessionID: parent.parentSessionID, code: "spawn_limit_exceeded", hash: promptHash, durationMs: Date.now() - started });
      return refusal("spawn_limit_exceeded", "root or spawn cap reached");
    }
    // Atomic process-local root/spawn check-and-reserve (spec §4).
    this.#rootReserved += 1;
    this.#spawnReserved += 1;

    const controller = new AbortController();
    let abortCode: SubagentErrorCode = "close_timeout";
    const link = (source: AbortSignal | undefined, code: SubagentErrorCode): void => {
      if (source === undefined) return;
      const fire = (): void => { abortCode = code; controller.abort(); };
      if (source.aborted) fire(); else source.addEventListener("abort", fire, { once: true });
    };
    // The admission-lifetime signal honors the call, the epoch and the runtime close.
    link(context.signal, "foreground_timeout");
    link(parent.controller.signal, "close_timeout");
    link(this.#closeController.signal, "close_timeout");

    const childSessionID = `sub-${randomUUID()}`;
    const request: OpenGenerationRequest = {
      snapshot: context.snapshot ?? { run: context.run, agent: context.agent, cwd: context.cwd },
      childSessionID,
      generation: 1,
      executionRunID: `run-${randomUUID()}`,
      agentExecutionID: randomUUID(),
      agent: operation.agent,
      description: operation.description,
      promptHash,
      signal: controller.signal,
    };
    const aborted = new Promise<never>((_, reject) => {
      if (controller.signal.aborted) reject(new AdmissionAborted(abortCode));
      else controller.signal.addEventListener("abort", () => reject(new AdmissionAborted(abortCode)), { once: true });
    });
    let worker: ChildGeneration | undefined;
    let factoryError: unknown;
    let admitted = false;
    // The promise boundary also catches synchronous factory throws (I-03: the
    // raw factory message must never escape execute()); the refusal stays classified.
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
        if (controller.signal.aborted) throw new AdmissionAborted(abortCode);
        throw factoryError ?? new Error("generation factory failed");
      }
      // Recheck closing after the factory resolves: no start past this boundary.
      if (this.#closing || parent.closed || controller.signal.aborted) throw new AdmissionAborted(abortCode);
      const record: ChildRecord = { childSessionID, generation: 1, controller, request, context, worker, settled: false };
      // Register job/controller/observer BEFORE start (spec §4).
      parent.children.set(childSessionID, record);
      this.#audit(context, "subagent.admitted", {
        parentSessionID: parent.parentSessionID,
        childSessionID,
        generation: record.generation,
        executionRunID: request.executionRunID,
        agentExecutionID: request.agentExecutionID,
        agent: operation.agent,
        background: operation.background,
        hash: promptHash,
        durationMs: Date.now() - started,
      });
      // Recheck immediately before start: an audit callback may have closed us.
      if (this.#closing || parent.closed || controller.signal.aborted) throw new AdmissionAborted(abortCode);
      admitted = true;
      record.drive = this.#drive(record, operation.prompt, parent);
      return { isError: false, sessionID: childSessionID, generation: record.generation, status: "running" };
    } catch (error) {
      this.#rootReserved -= 1;
      this.#spawnReserved -= 1;
      parent.children.delete(childSessionID);
      controller.abort();
      const code = error instanceof AdmissionAborted ? error.code : "child_failed";
      this.#audit(context, "subagent.refused", { parentSessionID: parent.parentSessionID, code, hash: promptHash, durationMs: Date.now() - started });
      return refusal(code, "admission failed before start");
    } finally {
      // A factory that resolves after the rollback is closed, never started; a
      // throwing close is contained so cleanup can never crash the host (I-03).
      void opening.then(async (generation) => {
        if (generation !== undefined && !admitted) {
          try { await generation.close(); } catch { /* best-effort late cleanup */ }
        }
      }).catch(() => {});
    }
  }

  /** Worker observer: a settled outcome releases the root slot exactly once. */
  async #drive(record: ChildRecord, prompt: string, parent: ParentEpoch): Promise<void> {
    const ids = { sessionID: record.childSessionID, generation: record.generation };
    try {
      const turn = await record.worker.run(prompt, record.controller.signal);
      this.#settle(record, parent, turn.final
        ? { isError: false, ...ids, status: "completed", truncated: false, output: "" }
        : { isError: false, ...ids, status: "paused", truncated: false, output: redactSecrets(turn.pauseReason ?? "") });
    } catch (error) {
      this.#settle(record, parent, record.controller.signal.aborted
        ? { isError: false, ...ids, status: "cancelled", truncated: false, output: "" }
        : { isError: true, code: "child_failed", ...ids, status: "failed", truncated: false, error: redactSecrets(error instanceof Error ? error.message : "child generation failed") });
    }
  }

  #settle(record: ChildRecord, parent: ParentEpoch, outcome: SubagentResult): void {
    if (record.settled) return;
    record.settled = true;
    this.#rootReserved -= 1;
    this.#audit(record.context, "subagent.settled", { parentSessionID: parent.parentSessionID, childSessionID: record.childSessionID, generation: record.generation, status: outcome.status, ...(outcome.code === undefined ? {} : { code: outcome.code }) });
    // The observer was installed at admission, so even a fast completion lands
    // here; runtime/epoch closing invalidates pending deliveries (spec §5).
    if (!this.#closing && !parent.closed) parent.deliver(outcome);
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
      // Publish the shared promise before any abort listener can reenter close.
      await Promise.resolve();
      epoch.controller.abort();
      await Promise.allSettled([...epoch.pending]);
      const budget = this.#deps.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
      const closeChildren = async (): Promise<void> => {
        // Await runners/observers and close resources inside the same bound: a
        // runner that ignores cancellation must not block `worker.close()`.
        const runners = Promise.allSettled([...epoch.children.values()].map((record) => record.drive).filter((drive): drive is Promise<void> => drive !== undefined));
        const resources = (async (): Promise<void> => {
          for (const record of epoch.children.values()) {
            try { await record.worker.close(); } catch { /* bounded best effort */ }
          }
        })();
        await Promise.all([runners, resources]);
      };
      const finished = await Promise.race([
        closeChildren().then(() => true),
        new Promise<boolean>((resolve) => { setTimeout(() => { resolve(false); }, budget); }),
      ]);
      if (!finished) {
        this.#audit({ run: "subagent-runtime", agent: "runtime" }, "subagent.close", { parentSessionID: epoch.parentSessionID, code: "close_timeout" });
      }
      epoch.children.clear();
      this.#rootReserved -= 1; // release the epoch's root slot exactly once
      this.#parents.delete(epoch.parentSessionID);
    })();
    return epoch.closePromise;
  }

  async close(): Promise<void> {
    if (this.#closePromise !== undefined) return this.#closePromise;
    this.#closing = true;
    this.#closePromise = (async () => {
      // Publish before aborting: a close listener may reenter `close()`.
      await Promise.resolve();
      // Abort every suspended admission before awaiting it (spec §5).
      this.#closeController.abort();
      await Promise.allSettled([...this.#pending]);
      for (const epoch of [...this.#parents.values()]) await this.#closeParent(epoch);
    })();
    return this.#closePromise;
  }
}

export function createSubagentRuntime(deps: SubagentRuntimeDeps): SubagentRuntime {
  return new Runtime(deps);
}
