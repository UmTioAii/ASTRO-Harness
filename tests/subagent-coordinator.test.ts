/**
 * Serial child coordination and complete runtime control (#703, Task 3 of #680).
 * RED: the coordinator and runtime control operations do not exist yet.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auditor, type AuditEvent } from "../src/audit";
import {
  ChildCoordinator,
  CoordinatorAdmissionError,
  type CoordinatorHost,
  type GenerationHandle,
  type GenerationStart,
} from "../src/subagents/coordinator";
import {
  createSubagentRuntime,
  type ChildGeneration,
  type ChildResumeState,
  type ChildTurn,
  type OpenGenerationRequest,
} from "../src/subagents/runtime";
import type { SubagentCallContext, SubagentResult } from "../src/subagents/types";
import { createSubagentTool } from "../src/tools/subagent";
import { ToolExecutor } from "../src/tools/executor";
import type { ToolResult } from "../src/tools/types";

type AnyRecord = Record<string, unknown>;
type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void };

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const flush = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
};
const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const CONTEXT: SubagentCallContext = {
  run: "r1",
  agent: "plan",
  cwd: "/tmp",
  snapshot: { run: "r1", agent: "plan", cwd: "/tmp", allow: ["read_file"], maxSteps: 7 },
};
const CREATE = { agent: "explore", description: "map src", prompt: "first prompt", background: true };

class FakeWorker implements ChildGeneration {
  readonly calls: string[] = [];
  readonly gates: Deferred<ChildTurn>[] = [];
  closeCalls = 0;
  constructor(private readonly options: { abortRejects?: boolean; turns?: ChildTurn[] } = {}) {}
  run(prompt: string, signal: AbortSignal): Promise<ChildTurn> {
    this.calls.push(prompt);
    const automatic = this.options.turns?.[this.calls.length - 1];
    if (automatic !== undefined) return Promise.resolve(automatic);
    const next = deferred<ChildTurn>();
    this.gates.push(next);
    if (this.options.abortRejects === true) {
      if (signal.aborted) return Promise.reject(new Error("provider aborted"));
      signal.addEventListener("abort", () => next.reject(new Error("provider aborted")), { once: true });
    }
    return next.promise;
  }
  async close(): Promise<void> { this.closeCalls += 1; }
}

class FakeHost implements CoordinatorHost {
  readonly starts: GenerationStart[] = [];
  readonly handles: GenerationHandle[] = [];
  readonly settlements: { handle: GenerationHandle | undefined; outcome: SubagentResult; deliver: boolean }[] = [];
  readonly delivered: SubagentResult[] = [];
  readonly audits: { tipo: string; payload: Record<string, unknown> }[] = [];
  readonly workers: FakeWorker[];
  active = 0;
  successfulStarts = 0;
  failNext?: "child_failed" | "spawn_limit_exceeded";
  onSettle?: () => void;

  constructor(workers: FakeWorker[]) { this.workers = workers; }

  admit(start: GenerationStart): Promise<GenerationHandle> {
    this.starts.push(start);
    if (this.failNext !== undefined) {
      const code = this.failNext;
      this.failNext = undefined;
      return Promise.reject(new CoordinatorAdmissionError(code));
    }
    const worker = this.workers[this.successfulStarts];
    if (worker === undefined) return Promise.reject(new CoordinatorAdmissionError("child_failed"));
    this.successfulStarts += 1;
    this.active += 1;
    const handle = { start, worker };
    this.handles.push(handle);
    return Promise.resolve(handle);
  }

  settle(handle: GenerationHandle | undefined, outcome: SubagentResult, deliver: boolean): void {
    this.onSettle?.();
    if (handle !== undefined) this.active -= 1;
    this.settlements.push({ handle, outcome, deliver });
    if (deliver) this.delivered.push(outcome);
  }

  audit(_context: SubagentCallContext, tipo: string, payload: Record<string, unknown>): void {
    this.audits.push({ tipo, payload });
  }
}

function coordinated(workers: FakeWorker[]): { coordinator: ChildCoordinator; host: FakeHost } {
  const host = new FakeHost(workers);
  return {
    host,
    coordinator: new ChildCoordinator({
      childSessionID: "sub-test",
      agent: "explore",
      description: "map src",
      context: CONTEXT,
      host,
    }),
  };
}

const completed = (messages: readonly unknown[] = [], checkpoint?: unknown): ChildTurn => ({
  final: true,
  messages,
  ...(checkpoint === undefined ? {} : { checkpoint }),
});

describe("ChildCoordinator serial workers and races (#703)", () => {
  test("drains one queued follow-up serially and refuses overflow before admission or generation consumption", async () => {
    const worker = new FakeWorker();
    const { coordinator, host } = coordinated([worker, new FakeWorker({ turns: [completed([])] })]);
    const created = await coordinator.enqueueOrStart({ ...CREATE, context: CONTEXT });
    expect(created).toMatchObject({ status: "running", generation: 1 });
    const queued = await coordinator.enqueueOrStart({ sessionID: "sub-test", prompt: "second prompt", background: true, context: CONTEXT });
    expect(queued).toMatchObject({ status: "running", generation: 1 });
    const full = await coordinator.enqueueOrStart({ sessionID: "sub-test", prompt: "must not run", background: true, context: CONTEXT });
    expect(full).toMatchObject({ isError: true, code: "child_queue_full", generation: 1 });
    expect(host.starts).toHaveLength(1);
    expect(host.active).toBe(1);
    expect(worker.calls).toEqual(["first prompt"]);

    worker.gates[0]!.resolve(completed([{ role: "assistant", content: "one" }]));
    await flush();
    expect(worker.calls).toEqual(["first prompt", "second prompt"]);
    expect(host.settlements).toHaveLength(0);
    worker.gates[1]!.resolve(completed([{ role: "assistant", content: "two" }]));
    await flush();
    expect(host.settlements).toHaveLength(1);
    expect(host.settlements[0]!.outcome).toMatchObject({ status: "completed", generation: 1, output: "two" });
    expect(host.settlements[0]!.outcome).not.toHaveProperty("queuedFollowUpDropped");
    expect(host.active).toBe(0);

    const next = await coordinator.enqueueOrStart({ sessionID: "sub-test", prompt: "third prompt", background: true, context: CONTEXT });
    expect(next).toMatchObject({ status: "running", generation: 2 });
    expect(host.starts.map((start) => start.generation)).toEqual([1, 2]);
    await coordinator.close();
  });

  test("cancel wins a follow-up race, drops the queue and publishes exactly one idempotent outcome", async () => {
    const worker = new FakeWorker();
    const { coordinator, host } = coordinated([worker]);
    await coordinator.enqueueOrStart({ ...CREATE, context: CONTEXT });
    await coordinator.enqueueOrStart({ sessionID: "sub-test", prompt: "queued", background: true, context: CONTEXT });
    expect(await coordinator.cancel()).toMatchObject({ isError: false, status: "cancelling", generation: 1 });
    expect(await coordinator.cancel()).toMatchObject({ isError: false, status: "cancelling", generation: 1 });
    expect(host.settlements).toHaveLength(0);
    worker.gates[0]!.resolve(completed([{ role: "assistant", content: "late" }]));
    await flush();
    const outcome = host.settlements[0]!.outcome;
    expect(outcome).toMatchObject({ isError: false, status: "cancelled", queuedFollowUpDropped: true });
    expect(outcome).not.toHaveProperty("code");
    expect(worker.calls).toEqual(["first prompt"]);
    expect(host.settlements).toHaveLength(1);
    expect(host.active).toBe(0);
    expect(await coordinator.cancel()).toBe(outcome);
    expect(await coordinator.wait(1, { timeoutMs: 1 })).toBe(outcome);
    expect(worker.closeCalls).toBe(1);
  });

  test("pause drops a queued prompt and close never starts it or emits a second outcome", async () => {
    const pausedWorker = new FakeWorker();
    const resumedWorker = new FakeWorker({ turns: [completed([])] });
    const paused = coordinated([pausedWorker, resumedWorker]);
    await paused.coordinator.enqueueOrStart({ ...CREATE, context: CONTEXT });
    await paused.coordinator.enqueueOrStart({ sessionID: "sub-test", prompt: "queued", background: true, context: CONTEXT });
    pausedWorker.gates[0]!.resolve({ final: false, messages: [{ role: "assistant", content: "partial" }], checkpoint: { step: 2 }, pauseReason: "approval needed" });
    await flush();
    expect(paused.host.settlements).toHaveLength(1);
    expect(paused.host.settlements[0]!.outcome).toMatchObject({ status: "paused", output: "approval needed", queuedFollowUpDropped: true });
    expect(pausedWorker.calls).toEqual(["first prompt"]);
    expect(await paused.coordinator.enqueueOrStart({ sessionID: "sub-test", prompt: "resume", background: true, context: CONTEXT })).toMatchObject({ status: "running", generation: 2 });
    expect(paused.host.starts[1]!.resume).toEqual({ messages: [{ role: "assistant", content: "partial" }], checkpoint: { step: 2 } });

    const closingWorker = new FakeWorker({ abortRejects: true });
    const closing = coordinated([closingWorker]);
    await closing.coordinator.enqueueOrStart({ ...CREATE, context: CONTEXT });
    await closing.coordinator.enqueueOrStart({ sessionID: "sub-test", prompt: "queued", background: true, context: CONTEXT });
    const waiting = closing.coordinator.wait(1, { timeoutMs: 1_000 });
    await closing.coordinator.close();
    expect(await waiting).toMatchObject({ status: "cancelled", queuedFollowUpDropped: true });
    expect(closingWorker.calls).toEqual(["first prompt"]);
    expect(closing.host.settlements).toHaveLength(1);
    expect(closing.host.delivered).toHaveLength(0);
    expect(await closing.coordinator.enqueueOrStart({ sessionID: "sub-test", prompt: "late", background: true, context: CONTEXT })).toMatchObject({ isError: true, code: "session_missing" });
  });

  test("transfers immutable completed/paused history and retains it across failed admission", async () => {
    const firstMessages = [{ role: "assistant", content: "first" }];
    const secondMessages = [{ role: "assistant", content: "second" }];
    const first = new FakeWorker({ turns: [completed(firstMessages, { step: 1 })] });
    const second = new FakeWorker({ turns: [completed(secondMessages, { step: 2 })] });
    const third = new FakeWorker({ turns: [completed([])] });
    const { coordinator, host } = coordinated([first, second, third]);
    await coordinator.enqueueOrStart({ ...CREATE, context: CONTEXT });
    await flush();

    host.failNext = "child_failed";
    const failed = await coordinator.enqueueOrStart({ sessionID: "sub-test", prompt: "retry me", background: true, context: { ...CONTEXT, snapshot: { ...CONTEXT.snapshot!, maxSteps: 999 } } });
    expect(failed).toMatchObject({ isError: true, code: "child_failed", generation: 2 });
    const resumed = await coordinator.enqueueOrStart({ sessionID: "sub-test", prompt: "retry me", background: true, context: CONTEXT });
    expect(resumed).toMatchObject({ status: "running", generation: 2 });
    expect(host.starts.map((start) => start.generation)).toEqual([1, 2, 2]);
    const retained = host.starts[1]!.resume;
    expect(retained).toBeDefined();
    expect(Object.isFrozen(retained)).toBe(true);
    expect(Object.isFrozen(retained!.messages)).toBe(true);
    expect(retained).toEqual({ messages: firstMessages, checkpoint: { step: 1 } });
    expect(host.starts[2]!.resume).toBe(retained);
    expect(host.starts[2]!.context.snapshot?.maxSteps).toBe(7);
    expect(host.starts[2]!.agent).toBe("explore");
    expect(host.starts[2]!.description).toBe("map src");
    await flush();

    await coordinator.enqueueOrStart({ sessionID: "sub-test", prompt: "newest", background: true, context: CONTEXT });
    expect(host.starts[3]!.resume).toEqual({ messages: secondMessages, checkpoint: { step: 2 } });
    expect(host.starts[3]!.resume).not.toBe(retained);
    await coordinator.close();
  });

  test("a reentrant follow-up cannot admit a generation while settlement is still publishing", async () => {
    const worker = new FakeWorker();
    const { coordinator, host } = coordinated([worker, new FakeWorker({ turns: [completed([])] })]);
    let reentrant: Promise<SubagentResult> | undefined;
    host.onSettle = () => {
      reentrant = coordinator.enqueueOrStart({ sessionID: "sub-test", prompt: "too early", background: true, context: CONTEXT });
    };
    await coordinator.enqueueOrStart({ ...CREATE, context: CONTEXT });
    worker.gates[0]!.resolve(completed([]));
    await flush();
    expect(await reentrant).toMatchObject({ isError: true, code: "child_settling", generation: 1 });
    expect(host.starts).toHaveLength(1);
    expect(host.active).toBe(0);
    host.onSettle = undefined;
    expect(await coordinator.enqueueOrStart({ sessionID: "sub-test", prompt: "after settlement", background: true, context: CONTEXT })).toMatchObject({ status: "running", generation: 2 });
    await coordinator.close();
  });

  test("close inside a synchronous worker start releases the foreground caller with the sole cancelled outcome", async () => {
    let coordinator!: ChildCoordinator;
    const turn = deferred<ChildTurn>();
    const worker: ChildGeneration = {
      run() {
        void coordinator.close();
        return turn.promise;
      },
      async close() {},
    };
    const host = new FakeHost([]);
    host.admit = (start) => {
      host.starts.push(start);
      host.active += 1;
      return Promise.resolve({ start, worker });
    };
    coordinator = new ChildCoordinator({ childSessionID: "sub-test", agent: "explore", description: "map src", context: CONTEXT, host });
    const pending = coordinator.enqueueOrStart({ ...CREATE, background: false, timeoutMs: 20, context: CONTEXT });
    const foreground = await pending;
    expect(foreground).toMatchObject({ isError: false, status: "cancelled", generation: 1 });
    expect(foreground).not.toHaveProperty("code");
    turn.resolve(completed([]));
    await flush();
    expect(host.settlements).toHaveLength(1);
    expect(host.settlements[0]!.outcome).toBe(foreground);
    expect(await coordinator.wait(1, { timeoutMs: 1 })).toBe(foreground);
    await coordinator.close();
  });

  test("registered waiters share one immutable outcome and suppress its automatic wake", async () => {
    const worker = new FakeWorker();
    const { coordinator, host } = coordinated([worker]);
    await coordinator.enqueueOrStart({ ...CREATE, context: CONTEXT });
    const first = coordinator.wait(1, { timeoutMs: 1_000 });
    const second = coordinator.wait(undefined, { timeoutMs: 1_000 });
    worker.gates[0]!.resolve(completed([{ role: "assistant", content: "done" }]));
    const [a, b] = await Promise.all([first, second]);
    expect(a).toBe(b);
    expect(Object.isFrozen(a)).toBe(true);
    expect(a.status).toBe("completed");
    expect(host.delivered).toHaveLength(0);
    expect(await coordinator.wait(1, { timeoutMs: 1 })).toBe(a);
  });

  test("wait abort and timeout are independent of the child and do not leave a delivery claim", async () => {
    const worker = new FakeWorker();
    const { coordinator, host } = coordinated([worker]);
    await coordinator.enqueueOrStart({ ...CREATE, context: CONTEXT });
    const ac = new AbortController();
    const abortedWait = coordinator.wait(1, { signal: ac.signal, timeoutMs: 1_000 });
    ac.abort();
    expect(await abortedWait).toMatchObject({ isError: false, status: "running" });
    expect(host.starts[0]!.controller.signal.aborted).toBe(false);
    expect(await coordinator.wait(1, { timeoutMs: 2 })).toMatchObject({ isError: false, status: "running" });
    expect(host.starts[0]!.controller.signal.aborted).toBe(false);
    worker.gates[0]!.resolve(completed([]));
    await flush();
    expect(host.delivered).toHaveLength(1);
  });

  test("same-turn abort before settlement removes the delivery claim synchronously", async () => {
    const worker = new FakeWorker();
    const { coordinator, host } = coordinated([worker]);
    await coordinator.enqueueOrStart({ ...CREATE, context: CONTEXT });
    const ac = new AbortController();
    const waiting = coordinator.wait(1, { signal: ac.signal, timeoutMs: 1_000 });
    ac.abort();
    coordinator.finishIfQueueEmpty(host.handles[0]!, completed([{ role: "assistant", content: "observer" }]));
    expect(await waiting).toMatchObject({ isError: false, status: "running" });
    expect(host.delivered).toHaveLength(1);
    expect(host.delivered[0]).toBe(host.settlements[0]!.outcome);
    expect(await coordinator.wait(1, { timeoutMs: 1 })).toBe(host.delivered[0]);
    expect(host.starts[0]!.controller.signal.aborted).toBe(false);
  });

  test("same-turn settlement before abort shares the settled outcome with the live waiter", async () => {
    const worker = new FakeWorker();
    const { coordinator, host } = coordinated([worker]);
    await coordinator.enqueueOrStart({ ...CREATE, context: CONTEXT });
    const ac = new AbortController();
    const waiting = coordinator.wait(1, { signal: ac.signal, timeoutMs: 1_000 });
    coordinator.finishIfQueueEmpty(host.handles[0]!, completed([{ role: "assistant", content: "waiter" }]));
    ac.abort();
    const settled = host.settlements[0]!.outcome;
    expect(await waiting).toBe(settled);
    expect(host.delivered).toHaveLength(0);
    expect(await coordinator.wait(1, { timeoutMs: 1 })).toBe(settled);
    expect(host.starts[0]!.controller.signal.aborted).toBe(false);
  });

  test("stale generations never cancel, enqueue or admit work", async () => {
    const worker = new FakeWorker({ abortRejects: true });
    const { coordinator, host } = coordinated([worker]);
    await coordinator.enqueueOrStart({ ...CREATE, context: CONTEXT });
    expect(await coordinator.enqueueOrStart({ sessionID: "sub-test", generation: 2, prompt: "stale", background: true, context: CONTEXT })).toMatchObject({ isError: true, code: "generation_stale", generation: 2 });
    expect(await coordinator.wait(2, { timeoutMs: 1 })).toMatchObject({ isError: true, code: "generation_stale", generation: 2 });
    expect(await coordinator.cancel(2)).toMatchObject({ isError: true, code: "generation_stale", generation: 2 });
    expect(host.starts).toHaveLength(1);
    expect(host.starts[0]!.controller.signal.aborted).toBe(false);
    await coordinator.close();
  });

  test("provider failure is child_failed and closes only its own generation", async () => {
    const failure = new FakeWorker();
    const sibling = new FakeWorker({ abortRejects: true });
    const failed = coordinated([failure]);
    const alive = coordinated([sibling]);
    await failed.coordinator.enqueueOrStart({ ...CREATE, context: CONTEXT });
    await alive.coordinator.enqueueOrStart({ ...CREATE, context: CONTEXT });
    failure.gates[0]!.reject(new Error("provider outage"));
    await flush();
    expect(failed.host.settlements[0]!.outcome).toMatchObject({ isError: true, code: "child_failed", status: "failed", error: "child generation failed" });
    expect(JSON.stringify(failed.host.settlements[0]!.outcome)).not.toContain("provider outage");
    expect(alive.host.settlements).toHaveLength(0);
    expect(alive.host.starts[0]!.controller.signal.aborted).toBe(false);
    await failed.coordinator.close();
    await alive.coordinator.close();
  });
});

interface RuntimeHarness {
  cwd: string;
  auditor: Auditor;
  runtime: ReturnType<typeof createSubagentRuntime>;
  requests: OpenGenerationRequest[];
  delivered: SubagentResult[];
  auditText: () => string;
}

function runtimeHarness(factory: (request: OpenGenerationRequest) => Promise<ChildGeneration>, onEvent?: (event: AuditEvent) => void): RuntimeHarness {
  const cwd = mkdtempSync(join(tmpdir(), "astro-subagent-coordinator-"));
  const auditor = new Auditor(join(cwd, "audit.jsonl"), { onEvent });
  const requests: OpenGenerationRequest[] = [];
  const delivered: SubagentResult[] = [];
  const runtime = createSubagentRuntime({
    auditor,
    maxActive: 4,
    spawnLimit: 8,
    closeTimeoutMs: 25,
    openGeneration: (request) => { requests.push(request); return factory(request); },
  });
  return { cwd, auditor, runtime, requests, delivered, auditText: () => readFileSync(join(cwd, "audit.jsonl"), "utf8") };
}

function executorFor(h: RuntimeHarness, parent: ReturnType<RuntimeHarness["runtime"]["openParent"]>): ToolExecutor {
  const tool = createSubagentTool({ runtime: parent, snapshot: () => CONTEXT.snapshot! });
  return new ToolExecutor({ tools: [tool], allow: ["subagent"], audit: h.auditor, permissionMode: "bypass", permission: "execute" });
}

async function call(executor: ToolExecutor, cwd: string, args: AnyRecord): Promise<{ result: ToolResult; parsed: AnyRecord }> {
  const result = await executor.run({ cwd, run: "r1", agent: "plan", permission: "execute" }, { id: randomCallID(), name: "subagent", arguments: JSON.stringify(args) });
  return { result, parsed: JSON.parse(result.output) as AnyRecord };
}
let callSequence = 0;
const randomCallID = (): string => `call-${callSequence += 1}`;

describe("runtime control and real ToolExecutor foreground behavior (#703)", () => {
  test("total foreground timeout includes suspended admission, stays retrievable and never wakes", async () => {
    const opening = deferred<ChildGeneration>();
    const late = new FakeWorker();
    const h = runtimeHarness(() => opening.promise);
    const parent = h.runtime.openParent({ parentSessionID: "p1", deliver: (outcome) => h.delivered.push(outcome) });
    const executor = executorFor(h, parent);
    const pending = call(executor, h.cwd, { ...CREATE, background: false, timeoutMs: 15 });
    await flush();
    const timedOut = await pending;
    expect(timedOut.result.isError).toBe(true);
    expect(timedOut.result.code).toBe("foreground_timeout");
    expect(timedOut.parsed).toMatchObject({ status: "cancelling", code: "foreground_timeout", generation: 1 });
    expect(timedOut.parsed.sessionID).toEqual(expect.any(String));
    expect(h.requests[0]!.signal.aborted).toBe(true);
    expect(h.delivered).toHaveLength(0);

    const retrieved = await call(executor, h.cwd, { action: "wait", sessionID: timedOut.parsed.sessionID, generation: 1, timeoutMs: 100 });
    expect(retrieved.parsed).toMatchObject({ isError: false, status: "cancelled", generation: 1 });
    expect(retrieved.parsed).not.toHaveProperty("code");
    expect(h.delivered).toHaveLength(0);
    opening.resolve(late);
    await flush();
    expect(late.calls).toEqual([]);
    expect(late.closeCalls).toBe(1);
    await h.runtime.close();
  });

  test("foreground timeout also bounds a suspended worker start and ordinary cancel stays non-error", async () => {
    const worker = new FakeWorker({ abortRejects: true });
    const h = runtimeHarness(() => Promise.resolve(worker));
    const parent = h.runtime.openParent({ parentSessionID: "p1", deliver: (outcome) => h.delivered.push(outcome) });
    const executor = executorFor(h, parent);
    const timedOut = await call(executor, h.cwd, { ...CREATE, background: false, timeoutMs: 15 });
    expect(timedOut.parsed).toMatchObject({ isError: true, code: "foreground_timeout", status: "cancelling" });
    expect(worker.calls).toEqual([CREATE.prompt]);
    const retrieved = await call(executor, h.cwd, { action: "wait", sessionID: timedOut.parsed.sessionID, generation: 1, timeoutMs: 100 });
    expect(retrieved.parsed).toMatchObject({ isError: false, status: "cancelled" });
    expect(retrieved.result.code).toBeUndefined();
    expect(h.delivered).toHaveLength(0);

    const ordinaryWorker = new FakeWorker({ abortRejects: true });
    const ordinary = runtimeHarness(() => Promise.resolve(ordinaryWorker));
    const ordinaryParent = ordinary.runtime.openParent({ parentSessionID: "p2", deliver: () => {} });
    const ordinaryExecutor = executorFor(ordinary, ordinaryParent);
    const running = await call(ordinaryExecutor, ordinary.cwd, CREATE);
    const cancelling = await call(ordinaryExecutor, ordinary.cwd, { action: "cancel", sessionID: running.parsed.sessionID });
    expect(cancelling.parsed).toMatchObject({ isError: false, status: "cancelling" });
    expect(cancelling.parsed).not.toHaveProperty("code");
    const cancelled = await call(ordinaryExecutor, ordinary.cwd, { action: "wait", sessionID: running.parsed.sessionID, timeoutMs: 100 });
    expect(cancelled.parsed).toMatchObject({ isError: false, status: "cancelled" });
    expect(cancelled.parsed).not.toHaveProperty("code");
    await h.runtime.close();
    await ordinary.runtime.close();
  });

  test("provider failure maps to a fixed public error through foreground ToolExecutor JSON without cancelling a sibling", async () => {
    const failed = new FakeWorker();
    const sibling = new FakeWorker();
    const workers = [failed, sibling];
    const canary = "PROVIDER_EXPLODED_ARBITRARY_PROMPT_FRAGMENT";
    const h = runtimeHarness(() => Promise.resolve(workers[h.requests.length - 1]!));
    const parent = h.runtime.openParent({ parentSessionID: "p1", deliver: (outcome) => h.delivered.push(outcome) });
    const executor = executorFor(h, parent);
    const failure = call(executor, h.cwd, { ...CREATE, background: false, timeoutMs: 100 });
    await flush();
    failed.gates[0]!.reject(new Error(`provider exploded: ${canary}`));
    const failedResult = await failure;
    expect(failedResult.parsed).toMatchObject({ isError: true, code: "child_failed", status: "failed", error: "child generation failed" });
    expect(failedResult.result.output).not.toContain(canary);
    expect(failedResult.result.output).not.toContain("provider exploded");
    const running = await call(executor, h.cwd, { ...CREATE, description: "sibling" });
    expect(running.parsed.status).toBe("running");
    expect(h.requests[1]!.signal.aborted).toBe(false);
    sibling.gates[0]!.resolve(completed([]));
    await flush();
    await h.runtime.close();
  });

  test("background delivery and explicit wait never expose arbitrary worker rejection text", async () => {
    const worker = new FakeWorker();
    const canary = "BACKGROUND_PROVIDER_CANARY_NOT_A_SECRET_PATTERN";
    const h = runtimeHarness(() => Promise.resolve(worker));
    const parent = h.runtime.openParent({ parentSessionID: "p1", deliver: (outcome) => h.delivered.push(outcome) });
    const executor = executorFor(h, parent);
    const created = await call(executor, h.cwd, CREATE);
    worker.gates[0]!.reject(new Error(`provider returned prompt: ${canary}`));
    await flush();
    const retrieved = await call(executor, h.cwd, { action: "wait", sessionID: created.parsed.sessionID, generation: 1, timeoutMs: 100 });
    expect(h.delivered).toHaveLength(1);
    expect(h.delivered[0]).toMatchObject({ isError: true, code: "child_failed", status: "failed", error: "child generation failed" });
    expect(retrieved.parsed).toMatchObject({ isError: true, code: "child_failed", status: "failed", error: "child generation failed" });
    expect(retrieved.result.output).not.toContain(canary);
    expect(JSON.stringify(h.delivered)).not.toContain(canary);
    expect(h.auditText()).not.toContain(canary);
    await h.runtime.close();
  });

  test("wait aborted reentrantly by the settled audit receives the shared completed outcome", async () => {
    const worker = new FakeWorker();
    const ac = new AbortController();
    const h = runtimeHarness(() => Promise.resolve(worker), (event) => {
      if (event.tipo === "subagent.settled") ac.abort();
    });
    const parent = h.runtime.openParent({ parentSessionID: "p1", deliver: (outcome) => h.delivered.push(outcome) });
    const created = await parent.execute(CREATE, CONTEXT);
    const sessionID = (created as AnyRecord).sessionID as string;
    const waiting = parent.execute({ action: "wait", sessionID, timeoutMs: 1_000 }, { ...CONTEXT, signal: ac.signal });
    worker.gates[0]!.resolve(completed([{ role: "assistant", content: "settled" }]));
    await flush();
    const interrupted = await waiting;
    const later = await parent.execute({ action: "wait", sessionID, timeoutMs: 1 }, CONTEXT);
    await h.runtime.close();
    expect(interrupted).toMatchObject({ isError: false, status: "completed", output: "settled" });
    expect(interrupted).toBe(later);
    expect(h.delivered).toHaveLength(0);
    expect(worker.closeCalls).toBe(1);
    expect(h.requests[0]!.signal.aborted).toBe(false);
  });

  test("wait aborted reentrantly by resource close keeps the outcome and pre-close delivery decision", async () => {
    const worker = new FakeWorker();
    const ac = new AbortController();
    worker.close = async () => {
      worker.closeCalls += 1;
      ac.abort();
    };
    const h = runtimeHarness(() => Promise.resolve(worker));
    const parent = h.runtime.openParent({ parentSessionID: "p1", deliver: (outcome) => h.delivered.push(outcome) });
    const created = await parent.execute(CREATE, CONTEXT);
    const sessionID = (created as AnyRecord).sessionID as string;
    const waiting = parent.execute({ action: "wait", sessionID, timeoutMs: 1_000 }, { ...CONTEXT, signal: ac.signal });
    worker.gates[0]!.resolve(completed([{ role: "assistant", content: "settled" }]));
    await flush();
    const interrupted = await waiting;
    const later = await parent.execute({ action: "wait", sessionID, timeoutMs: 1 }, CONTEXT);
    await h.runtime.close();
    expect(interrupted).toMatchObject({ isError: false, status: "completed", output: "settled" });
    expect(interrupted).toBe(later);
    expect(h.delivered).toHaveLength(0);
    expect(worker.closeCalls).toBe(1);
    expect(h.requests[0]!.signal.aborted).toBe(false);
  });

  test("a concurrent continuation is refused during provisional admission and the admitted prompt runs after success", async () => {
    const first = new FakeWorker({ turns: [completed([])] });
    const second = new FakeWorker({ abortRejects: true });
    const admission = deferred<ChildGeneration>();
    const h = runtimeHarness((request) => request.generation === 1 ? Promise.resolve(first) : admission.promise);
    const parent = h.runtime.openParent({ parentSessionID: "p1", deliver: (outcome) => h.delivered.push(outcome) });
    const created = await parent.execute(CREATE, CONTEXT);
    await flush();
    const sessionID = (created as AnyRecord).sessionID as string;
    const admitted = parent.execute({ sessionID, prompt: "admitted continuation", background: true }, CONTEXT);
    const concurrent = parent.execute({ sessionID, prompt: "must be refused", background: true }, CONTEXT);
    const concurrentResult = await concurrent;
    admission.resolve(second);
    const admittedResult = await admitted;
    await h.runtime.close();
    expect(concurrentResult).toMatchObject({ isError: true, code: "child_settling", generation: 2 });
    expect(admittedResult).toMatchObject({ isError: false, status: "running", generation: 2 });
    expect(h.requests).toHaveLength(2);
    expect(second.calls).toEqual(["admitted continuation"]);
  });

  test("a concurrent continuation gets a classified refusal when provisional admission fails", async () => {
    const first = new FakeWorker({ turns: [completed([])] });
    const admission = deferred<ChildGeneration>();
    const h = runtimeHarness((request) => request.generation === 1 ? Promise.resolve(first) : admission.promise);
    const parent = h.runtime.openParent({ parentSessionID: "p1", deliver: (outcome) => h.delivered.push(outcome) });
    const created = await parent.execute(CREATE, CONTEXT);
    await flush();
    const sessionID = (created as AnyRecord).sessionID as string;
    const admitted = parent.execute({ sessionID, prompt: "failed continuation", background: true }, CONTEXT);
    const concurrent = parent.execute({ sessionID, prompt: "must not vanish", background: true }, CONTEXT);
    const concurrentResult = await concurrent;
    admission.reject(new Error("ADMISSION_CANARY_NEVER_PUBLIC"));
    const admittedResult = await admitted;
    const stale = await parent.execute({ action: "wait", sessionID, generation: 2, timeoutMs: 1 }, CONTEXT);
    await h.runtime.close();
    expect(concurrentResult).toMatchObject({ isError: true, code: "child_settling", generation: 2 });
    expect(admittedResult).toMatchObject({ isError: true, code: "child_failed", generation: 2 });
    expect(stale).toMatchObject({ isError: true, code: "generation_stale", generation: 2 });
    expect(h.requests).toHaveLength(2);
    expect(h.delivered.filter((outcome) => outcome.generation === 2)).toHaveLength(0);
    expect(JSON.stringify([admittedResult, concurrentResult])).not.toContain("ADMISSION_CANARY_NEVER_PUBLIC");
  });

  test("foreign IDs are denied and stale generations are isolated from current work", async () => {
    const worker = new FakeWorker();
    const h = runtimeHarness(() => Promise.resolve(worker));
    const p1 = h.runtime.openParent({ parentSessionID: "p1", deliver: () => {} });
    const p2 = h.runtime.openParent({ parentSessionID: "p2", deliver: () => {} });
    const created = await p1.execute(CREATE, CONTEXT);
    const sessionID = (created as AnyRecord).sessionID as string;
    for (const operation of [
      { action: "wait" as const, sessionID, timeoutMs: 1 },
      { action: "cancel" as const, sessionID },
      { sessionID, prompt: "foreign", background: true },
    ]) {
      expect(await p2.execute(operation, CONTEXT)).toMatchObject({ isError: true, code: "ownership_denied" });
    }
    expect(await p1.execute({ action: "wait", sessionID: "missing", timeoutMs: 1 }, CONTEXT)).toMatchObject({ isError: true, code: "session_missing" });
    expect(await p1.execute({ action: "cancel", sessionID, generation: 2 }, CONTEXT)).toMatchObject({ isError: true, code: "generation_stale" });
    expect(h.requests).toHaveLength(1);
    expect(h.requests[0]!.signal.aborted).toBe(false);
    await h.runtime.close();
  });

  test("background work survives wait cancellation and continuation audit remains hash-only with cumulative scope", async () => {
    const first = new FakeWorker();
    const second = new FakeWorker({ turns: [completed([{ role: "assistant", content: "new" }])] });
    const workers = [first, second];
    const h = runtimeHarness(() => Promise.resolve(workers[h.requests.length - 1]!));
    const parent = h.runtime.openParent({ parentSessionID: "p1", deliver: (outcome) => h.delivered.push(outcome) });
    const created = await parent.execute(CREATE, CONTEXT);
    const sessionID = (created as AnyRecord).sessionID as string;
    const ac = new AbortController();
    const waiting = parent.execute({ action: "wait", sessionID, timeoutMs: 1_000 }, { ...CONTEXT, signal: ac.signal });
    ac.abort();
    expect(await waiting).toMatchObject({ isError: false, status: "running" });
    expect(h.requests[0]!.signal.aborted).toBe(false);
    first.gates[0]!.resolve(completed([{ role: "assistant", content: "old" }], { step: 3 }));
    await flush();

    const secretPrompt = `CONTINUE_CANARY_${sha256("prompt")}`;
    const continued = await parent.execute({ sessionID, prompt: secretPrompt, background: true }, { ...CONTEXT, snapshot: { ...CONTEXT.snapshot!, maxSteps: 999 } });
    expect(continued).toMatchObject({ status: "running", generation: 2 });
    await flush();
    expect(h.requests[1]!.snapshot.maxSteps).toBe(7);
    expect(h.requests[1]!.description).toBe(CREATE.description);
    expect(h.requests[1]!.resume).toEqual({ messages: [{ role: "assistant", content: "old" }], checkpoint: { step: 3 } });
    expect(h.requests[1]!.promptHash).toBe(sha256(secretPrompt));
    expect(h.auditText()).not.toContain(secretPrompt);
    expect(h.auditText()).not.toContain(CREATE.prompt);
    await h.runtime.close();
  });
});
