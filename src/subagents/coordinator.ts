/**
 * Process-local serial child coordinator (#703/#708, Tasks 3-4 of #680; spec §5).
 * Follow-ups share the active generation; a settled generation is replaced by
 * an explicitly admitted new one. Results and waiters are generation-scoped.
 */
import { createHash } from "node:crypto";
import { redactSecrets } from "../sanitize-external";
import type { ParentExecutionSnapshot, SubagentCallContext, SubagentErrorCode, SubagentGenerationScope, SubagentGenerationUsage, SubagentResult } from "./types";
import type { ChildGeneration, ChildResumeState, ChildTurn, OwnedChildGeneration } from "./runtime";

const DEFAULT_FOREGROUND_TIMEOUT_MS = 30_000;

export class CoordinatorAdmissionError extends Error {
  readonly code: SubagentErrorCode;
  constructor(code: SubagentErrorCode) {
    super("generation admission failed");
    this.name = "CoordinatorAdmissionError";
    this.code = code;
  }
}

export interface GenerationStart {
  readonly childSessionID: string;
  readonly generation: number;
  readonly controller: AbortController;
  readonly context: SubagentCallContext;
  readonly agent: string;
  readonly description: string;
  readonly promptHash: string;
  readonly resume?: ChildResumeState;
  /** Cumulative original scope of the lineage, supplied by the last admitted generation (spec §3). */
  readonly original?: SubagentGenerationScope;
}

export interface GenerationHandle {
  readonly start: GenerationStart;
  readonly worker: ChildGeneration;
  /** Runtime-owned signal listener cleanup; invoked before the slot is released. */
  readonly detach?: () => void;
}

export interface CoordinatorHost {
  /** The synchronous prefix checks/reserves and invokes the factory before returning. */
  admit(start: GenerationStart): Promise<GenerationHandle>;
  /** Publishes one outcome and releases its active reservation, if admission succeeded. */
  settle(handle: GenerationHandle | undefined, outcome: SubagentResult, deliver: boolean): void;
  /** Task 4 inbox hooks; standalone coordinator hosts retain the legacy local path. */
  register?(childSessionID: string, generation: number, preclaim: boolean): void;
  update?(childSessionID: string, generation: number, outcome: SubagentResult): void;
  preclaim?(childSessionID: string, generation: number): void;
  discard?(childSessionID: string, generation: number, outcome: SubagentResult): void;
  markDelivered?(childSessionID: string, generation: number): void;
  wait?(childSessionID: string, generation: number | undefined, options: { signal?: AbortSignal; timeoutMs?: number }): Promise<SubagentResult>;
  audit?(context: SubagentCallContext, tipo: string, payload: Record<string, unknown>): void;
}

export type CoordinatorEnqueue = {
  context: SubagentCallContext;
  prompt: string;
  background: boolean;
  timeoutMs?: number;
  generation?: number;
} & (
  | { agent: string; description: string; sessionID?: never }
  | { sessionID: string; agent?: never; description?: never }
);

interface QueuedFollowUp {
  readonly prompt: string;
  readonly context: SubagentCallContext;
}

interface Waiter {
  resolve: (outcome: SubagentResult) => void;
}

interface GenerationState {
  readonly generation: number;
  readonly controller: AbortController;
  previous?: GenerationState;
  status: "running" | "waiting" | "cancelling" | "settling";
  foreground: boolean;
  handle?: GenerationHandle;
  admission?: Promise<GenerationHandle>;
  drive?: Promise<void>;
  resourceClose?: Promise<void>;
  result?: SubagentResult;
  queue?: QueuedFollowUp;
  queuedFollowUpDropped: boolean;
  settled: boolean;
  publishing?: boolean;
  closeOutcome?: SubagentResult;
  readonly waiters: Set<Waiter>;
  readonly cleanups: Set<() => void>;
  admissionCleanup?: () => void;
}

const refusal = (code: SubagentErrorCode, error: string): SubagentResult => ({
  isError: true, code, status: "failed", truncated: false, error,
});

function turnOutput(turn: ChildTurn): string {
  for (let index = turn.messages.length - 1; index >= 0; index -= 1) {
    const message = turn.messages[index];
    if (typeof message !== "object" || message === null) continue;
    const candidate = message as { role?: unknown; content?: unknown };
    if (candidate.role === "assistant" && typeof candidate.content === "string") return redactSecrets(candidate.content);
  }
  return "";
}

/** One stable child record; mutable generation records never rewrite its scope. */
export class ChildCoordinator {
  readonly childSessionID: string;
  readonly #agent: string;
  readonly #description: string;
  readonly #snapshot: ParentExecutionSnapshot;
  readonly #host: CoordinatorHost;
  readonly #states = new Map<number, GenerationState>();
  #current?: GenerationState;
  #resume?: ChildResumeState;
  /** Worker of the last admitted generation; its execution/usage become the next generation's `original`. */
  #lastWorker?: ChildGeneration;
  #closed = false;
  #closePromise?: Promise<void>;

  constructor(options: {
    childSessionID: string;
    agent: string;
    description: string;
    context: SubagentCallContext;
    host: CoordinatorHost;
  }) {
    this.childSessionID = options.childSessionID;
    this.#agent = options.agent;
    this.#description = options.description;
    this.#snapshot = options.context.snapshot ?? { run: options.context.run, agent: options.context.agent, cwd: options.context.cwd };
    this.#host = options.host;
  }

  async enqueueOrStart(input: CoordinatorEnqueue): Promise<SubagentResult> {
    if (this.#closed) return refusal("session_missing", "child coordinator is closed");
    const accepted = this.#accept(input);
    if ("isError" in accepted) return accepted;
    const { state, started } = accepted;
    let expired = false;
    const abandon = (): void => {
      if (!state.settled) expired = true;
    };
    if (!input.background) {
      if (input.context.signal?.aborted === true && !state.settled) expired = true;
      else input.context.signal?.addEventListener("abort", abandon, { once: true });
    }
    const work = (async (): Promise<SubagentResult> => {
      try {
        const admissionFailure = await started;
        if (admissionFailure !== undefined) return admissionFailure;
        if (input.background) return { isError: false, sessionID: this.childSessionID, generation: state.generation, status: "running" };
        const outcome = state.result ?? await this.#awaitOutcome(state);
        if (!expired) this.#host.markDelivered?.(this.childSessionID, state.generation);
        return outcome;
      } finally {
        if (!input.background) input.context.signal?.removeEventListener("abort", abandon);
      }
    })();
    if (input.background) return work;

    let timer: ReturnType<typeof setTimeout> | undefined;
    const interruption = new Promise<SubagentResult>((resolve) => {
      timer = setTimeout(() => {
        if (state.settled) return;
        expired = true;
        this.#requestCancel(state, input.context);
        resolve({
          isError: true,
          code: "foreground_timeout",
          sessionID: this.childSessionID,
          generation: state.generation,
          status: "cancelling",
          truncated: false,
          error: "foreground deadline exceeded",
        });
      }, input.timeoutMs ?? DEFAULT_FOREGROUND_TIMEOUT_MS);
    });
    try {
      return await Promise.race([work, interruption]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  #accept(input: CoordinatorEnqueue): { state: GenerationState; started: Promise<SubagentResult | undefined> } | SubagentResult {
    const current = this.#current;
    if (current?.publishing === true && "sessionID" in input) {
      if (input.generation !== undefined && input.generation !== current.generation) return this.#identifiedFailure("generation_stale", input.generation);
      return this.#identifiedFailure("child_settling", current.generation);
    }
    if (current !== undefined && !current.settled) {
      if (!("sessionID" in input) || typeof input.sessionID !== "string") return refusal("invalid_request", "child already exists");
      if (input.generation !== undefined && input.generation !== current.generation) return this.#identifiedFailure("generation_stale", input.generation);
      if (current.status === "cancelling" || current.status === "settling" || current.handle === undefined) return this.#identifiedFailure("child_settling", current.generation);
      if (current.queue !== undefined) return this.#identifiedFailure("child_queue_full", current.generation);
      current.queue = { prompt: input.prompt, context: input.context };
      current.foreground ||= !input.background;
      if (!input.background) {
        this.#host.preclaim?.(this.childSessionID, current.generation);
        this.#linkForeground(current, input.context);
      }
      this.#host.audit?.(input.context, "subagent.follow_up", {
        childSessionID: this.childSessionID,
        generation: current.generation,
        hash: this.#hash(input.prompt),
      });
      return { state: current, started: Promise.resolve(undefined) };
    }

    if (current !== undefined && "sessionID" in input && input.generation !== undefined && input.generation !== current.generation) {
      // A settled generation accepts exactly the next explicit generation (spec §5);
      // anything older or further ahead never cancels, enqueues or admits work.
      if (!(current.settled && input.generation === current.generation + 1)) {
        return this.#identifiedFailure("generation_stale", input.generation);
      }
    }
    if (current === undefined && "sessionID" in input && typeof input.sessionID === "string") {
      return this.#identifiedFailure("generation_stale", input.generation ?? 1);
    }
    if (current !== undefined && !("sessionID" in input)) return refusal("invalid_request", "child already exists");

    const state: GenerationState = {
      generation: (current?.generation ?? 0) + 1,
      controller: new AbortController(),
      previous: current,
      status: "running",
      foreground: !input.background,
      queuedFollowUpDropped: false,
      settled: false,
      waiters: new Set(),
      cleanups: new Set(),
    };
    this.#current = state;
    this.#states.set(state.generation, state);
    // The active outcome exists before admission can invoke or start a worker.
    this.#host.register?.(this.childSessionID, state.generation, !input.background);
    this.#linkAdmission(state, input.context, input.background);
    return { state, started: this.#startAdmission(state, input.prompt, input.context) };
  }

  #startAdmission(state: GenerationState, prompt: string, context: SubagentCallContext): Promise<SubagentResult | undefined> {
    return (async (): Promise<SubagentResult | undefined> => {
      try {
        // New generations revalidate against the CURRENT parent snapshot (spec §3);
        // a running generation keeps the scope frozen at its own admission.
        const owned = this.#lastWorker as OwnedChildGeneration | undefined;
        const start: GenerationStart = {
          childSessionID: this.childSessionID,
          generation: state.generation,
          controller: state.controller,
          context: { ...context, snapshot: context.currentSnapshot ?? this.#snapshot },
          agent: this.#agent,
          description: this.#description,
          promptHash: this.#hash(prompt),
          ...(this.#resume === undefined ? {} : { resume: this.#resume }),
          ...(owned?.execution === undefined ? {} : { original: {
            snapshot: owned.execution,
            usage: owned.usage ?? { steps: 0, turns: 0, rounds: 0, costUsd: 0 } as SubagentGenerationUsage,
          } }),
        };
        state.admission = this.#host.admit(start);
        const handle = await state.admission;
        state.handle = handle;
        this.#lastWorker = handle.worker;
        state.admissionCleanup?.();
        state.admissionCleanup = undefined;
        if (state.settled) return state.result;
        if (this.#closed || state.status === "cancelling") {
          this.#settle(state, this.#cancelled(state), true);
          return state.result;
        }
        state.previous = undefined;
        // The sole consume boundary: no failed factory/admission can reach it.
        this.#resume = undefined;
        this.#run(state, prompt);
        return undefined;
      } catch (error) {
        state.admissionCleanup?.();
        state.admissionCleanup = undefined;
        if (this.#closed) {
          const code = error instanceof CoordinatorAdmissionError ? error.code : "close_timeout";
          this.#restoreFailedAdmission(state);
          return refusal(code, "admission closed before start");
        }
        if (state.status === "cancelling") {
          // Admission already rolled back its own reservation; preserve the
          // prior resume state because no successful start consumed it.
          this.#settle(state, this.#cancelled(state), true);
          return state.result;
        }
        const code = error instanceof CoordinatorAdmissionError ? error.code : "child_failed";
        const hadPrevious = state.previous !== undefined;
        this.#restoreFailedAdmission(state);
        return hadPrevious ? this.#identifiedFailure(code, state.generation) : refusal(code, "admission failed before start");
      }
    })();
  }

  #restoreFailedAdmission(state: GenerationState): void {
    if (this.#current === state) this.#current = state.previous;
    this.#states.delete(state.generation);
    this.#detach(state);
    const failure = this.#identifiedFailure("child_failed", state.generation);
    this.#host.discard?.(this.childSessionID, state.generation, failure);
    for (const waiter of state.waiters) waiter.resolve(failure);
    state.waiters.clear();
  }

  #run(state: GenerationState, prompt: string): void {
    const handle = state.handle;
    if (handle === undefined || state.settled) return;
    state.status = "running";
    this.#host.update?.(this.childSessionID, state.generation, this.#active(state));
    let running: Promise<ChildTurn>;
    try {
      running = handle.worker.run(prompt, state.controller.signal);
    } catch (error) {
      running = Promise.reject(error);
    }
    state.drive = running.then(
      (turn) => { this.finishIfQueueEmpty(handle, turn); },
      () => {
        if (state.settled) return;
        if (state.controller.signal.aborted || state.status === "cancelling") {
          this.#settle(state, this.#cancelled(state));
        } else {
          this.#settle(state, {
            isError: true,
            code: "child_failed",
            sessionID: this.childSessionID,
            generation: state.generation,
            status: "failed",
            truncated: false,
            error: "child generation failed",
          });
        }
      },
    );
  }

  /** Atomically drains one accepted follow-up or settles the current generation. */
  finishIfQueueEmpty(handle: GenerationHandle, turn: ChildTurn): void {
    const state = this.#states.get(handle.start.generation);
    if (state === undefined || state.handle !== handle || state.settled) return;
    if (this.#closed || state.status === "cancelling" || state.controller.signal.aborted) {
      this.#settle(state, this.#cancelled(state));
      return;
    }
    if (!turn.final) {
      this.#replaceResume(state, turn);
      this.#settle(state, {
        isError: false,
        sessionID: this.childSessionID,
        generation: state.generation,
        status: "paused",
        truncated: false,
        output: redactSecrets(turn.pauseReason ?? ""),
      });
      return;
    }
    this.#replaceResume(state, turn);
    const queued = state.queue;
    if (queued !== undefined) {
      state.queue = undefined;
      state.status = "waiting";
      this.#host.update?.(this.childSessionID, state.generation, this.#active(state));
      // Commit the next run before returning to any cancel/follow-up caller.
      this.#run(state, queued.prompt);
      return;
    }
    this.#settle(state, {
      isError: false,
      sessionID: this.childSessionID,
      generation: state.generation,
      status: "completed",
      truncated: false,
      output: turnOutput(turn),
    });
  }

  async wait(generation?: number, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<SubagentResult> {
    if (this.#host.wait !== undefined) return this.#host.wait(this.childSessionID, generation, options);
    const state = this.#stateFor(generation);
    if (state === undefined) return this.#identifiedFailure(this.#closed ? "session_missing" : "generation_stale", generation ?? 1);
    if (state.result !== undefined) return state.result;
    if (this.#closed) return state.closeOutcome ?? this.#cancelled(state);

    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const waiter: Waiter = { resolve: () => {} };
    const outcome = new Promise<SubagentResult>((resolve) => { waiter.resolve = resolve; });
    state.waiters.add(waiter);
    const interrupted = new Promise<SubagentResult>((resolve) => {
      const finish = (): void => {
        state.waiters.delete(waiter);
        resolve(state.result ?? this.#active(state));
      };
      onAbort = finish;
      if (options.signal?.aborted === true) finish();
      else options.signal?.addEventListener("abort", finish, { once: true });
      timer = setTimeout(finish, options.timeoutMs ?? DEFAULT_FOREGROUND_TIMEOUT_MS);
    });
    try {
      return await Promise.race([outcome, interrupted]);
    } finally {
      state.waiters.delete(waiter);
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort !== undefined) options.signal?.removeEventListener("abort", onAbort);
    }
  }

  async cancel(generation?: number): Promise<SubagentResult> {
    const state = this.#stateFor(generation);
    if (state === undefined) return this.#identifiedFailure(this.#closed ? "session_missing" : "generation_stale", generation ?? 1);
    if (state.result !== undefined) return state.result;
    if (state.status === "settling") return this.#active(state);
    if (state.status === "running" || state.status === "waiting") this.#requestCancel(state, state.handle?.start.context);
    return this.#active(state);
  }

  /**
   * Task 9 (#773, spec §5): handoff blockers of the current generation. A
   * non-settled or `paused` generation keeps `childrenActive`; a `paused`
   * generation without a retained checkpoint also reports `checkpointMissing`
   * (paused checkpoints are process-local and never transfer).
   */
  handoffBlockers(): { childrenActive: boolean; checkpointMissing: boolean } {
    const current = this.#current;
    if (current === undefined || this.#closed) return { childrenActive: false, checkpointMissing: false };
    if (!current.settled) return { childrenActive: true, checkpointMissing: false };
    if (current.result?.status === "paused") {
      return { childrenActive: true, checkpointMissing: this.#resume === undefined };
    }
    return { childrenActive: false, checkpointMissing: false };
  }

  #requestCancel(state: GenerationState, context: SubagentCallContext | undefined): void {
    if (state.settled || (state.status !== "running" && state.status !== "waiting")) return;
    state.status = "cancelling";
    this.#dropQueue(state);
    this.#host.update?.(this.childSessionID, state.generation, this.#active(state));
    this.#host.audit?.(context ?? state.handle?.start.context ?? { run: "", agent: "", cwd: "" }, "subagent.cancel", {
      childSessionID: this.childSessionID,
      generation: state.generation,
    });
    state.controller.abort();
  }

  #awaitOutcome(state: GenerationState): Promise<SubagentResult> {
    if (state.closeOutcome !== undefined) return Promise.resolve(state.closeOutcome);
    return new Promise((resolve) => { state.waiters.add({ resolve }); });
  }

  #active(state: GenerationState): SubagentResult {
    return { isError: false, sessionID: this.childSessionID, generation: state.generation, status: state.status };
  }

  #cancelled(state: GenerationState): SubagentResult {
    return {
      isError: false,
      sessionID: this.childSessionID,
      generation: state.generation,
      status: "cancelled",
      truncated: false,
      output: "",
    };
  }

  #settle(state: GenerationState, base: SubagentResult, retainResume = false): void {
    if (state.settled) return;
    state.settled = true;
    state.publishing = true;
    state.status = "settling";
    this.#dropQueue(state);
    this.#detach(state);
    if (!retainResume && (base.status === "cancelled" || base.status === "failed")) this.#resume = undefined;
    const outcome = state.closeOutcome ?? Object.freeze(state.queuedFollowUpDropped
      ? { ...base, queuedFollowUpDropped: true } as SubagentResult
      : base);
    state.result = outcome;
    this.#states.set(state.generation, state);
    const handle = state.handle;
    const deliver = handle !== undefined && !this.#closed && !state.foreground && state.waiters.size === 0;
    try {
      // The host's inbox arbitrates before resource close, audit or observers.
      this.#host.settle(handle, outcome, deliver);
    } catch {
      // Outcome storage and waiter settlement are not observer-dependent.
    } finally {
      this.#closeResources(state);
      for (const waiter of state.waiters) waiter.resolve(outcome);
      state.waiters.clear();
      state.publishing = false;
    }
  }

  #closeResources(state: GenerationState): void {
    if (state.handle === undefined || state.resourceClose !== undefined) return;
    try {
      state.resourceClose = Promise.resolve(state.handle.worker.close()).catch(() => {});
    } catch {
      state.resourceClose = Promise.resolve();
    }
  }

  #replaceResume(state: GenerationState, turn: ChildTurn): void {
    if (this.#current !== state || state.settled) return;
    this.#resume = Object.freeze({
      messages: Object.freeze([...turn.messages]),
      ...(turn.checkpoint === undefined ? {} : { checkpoint: turn.checkpoint }),
    });
  }

  #dropQueue(state: GenerationState): void {
    if (state.queue === undefined) return;
    state.queue = undefined;
    state.queuedFollowUpDropped = true;
  }

  #stateFor(generation: number | undefined): GenerationState | undefined {
    if (generation !== undefined) return this.#states.get(generation);
    return this.#current;
  }

  #identifiedFailure(code: SubagentErrorCode, generation: number): SubagentResult {
    return {
      isError: true,
      code,
      sessionID: this.childSessionID,
      generation,
      status: "failed",
      truncated: false,
      error: code.replaceAll("_", " "),
    };
  }

  #linkAdmission(state: GenerationState, context: SubagentCallContext, background: boolean): void {
    if (!background) {
      this.#linkForeground(state, context);
      return;
    }
    if (context.signal === undefined) return;
    const abort = (): void => { state.controller.abort(); };
    if (context.signal.aborted) abort();
    else context.signal.addEventListener("abort", abort, { once: true });
    state.admissionCleanup = () => context.signal?.removeEventListener("abort", abort);
  }

  #linkForeground(state: GenerationState, context: SubagentCallContext): void {
    if (context.signal === undefined) return;
    const abort = (): void => { this.#requestCancel(state, context); };
    if (context.signal.aborted) abort();
    else context.signal.addEventListener("abort", abort, { once: true });
    const cleanup = (): void => context.signal?.removeEventListener("abort", abort);
    state.cleanups.add(cleanup);
  }

  #detach(state: GenerationState): void {
    state.admissionCleanup?.();
    state.admissionCleanup = undefined;
    for (const cleanup of state.cleanups) cleanup();
    state.cleanups.clear();
  }

  #hash(prompt: string): string {
    return createHash("sha256").update(prompt, "utf8").digest("hex");
  }

  close(): Promise<void> {
    if (this.#closePromise !== undefined) return this.#closePromise;
    this.#closed = true;
    this.#resume = undefined;
    const state = this.#current;
    if (state !== undefined && !state.settled) {
      state.status = "cancelling";
      this.#dropQueue(state);
      state.controller.abort();
      // A foreground caller must never hold close hostage to an uncooperative
      // provider. The actual outcome/slot still settle only at the run boundary.
      const local = Object.freeze(state.queuedFollowUpDropped
        ? { ...this.#cancelled(state), queuedFollowUpDropped: true } as SubagentResult
        : this.#cancelled(state));
      state.closeOutcome = local;
      this.#host.update?.(this.childSessionID, state.generation, local);
      for (const waiter of state.waiters) waiter.resolve(local);
      state.waiters.clear();
      this.#closeResources(state);
    }
    this.#closePromise = (async () => {
      if (state === undefined) return;
      const pending: Promise<unknown>[] = [];
      if (state.admission !== undefined) pending.push(state.admission);
      if (state.drive !== undefined) pending.push(state.drive);
      await Promise.allSettled(pending);
      if (state.resourceClose !== undefined) await state.resourceClose;
    })();
    return this.#closePromise;
  }
}
