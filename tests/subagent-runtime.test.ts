/**
 * Process-local `subagent` runtime: parent epochs, tracked admissions and the
 * immediate `running` return (#696, Task 2 of #680; spec §4/§5).
 *
 * RED: `src/subagents/runtime.ts` does not exist yet, so this suite cannot
 * even import — the failing run is the RED evidence for the PR.
 */
import { describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auditor } from "../src/audit";
import { SUBAGENT_LIMITS, type SubagentResult } from "../src/subagents/types";
import {
  createSubagentRuntime,
  type ChildGeneration,
  type ChildTurn,
  type OpenGenerationRequest,
  type SubagentRuntimeDeps,
} from "../src/subagents/runtime";

type AnyRecord = Record<string, unknown>;

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const flush = async (): Promise<void> => { await new Promise((r) => setTimeout(r, 0)); await new Promise((r) => setTimeout(r, 0)); };

/** Deferred gate: the test decides when a worker's "provider request" finishes. */
function gate<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

interface FakeGeneration extends ChildGeneration {
  runCalls: number;
  closeCalls: number;
  runGate: { promise: Promise<ChildTurn>; resolve: (t: ChildTurn) => void } | undefined;
}

/** Held worker by default; `instant` settles the run immediately (fast completion). */
function fakeGeneration(instant = false): FakeGeneration {
  const runGate = instant ? undefined : gate<ChildTurn>();
  return {
    runCalls: 0,
    closeCalls: 0,
    runGate,
    async run(): Promise<ChildTurn> {
      this.runCalls += 1;
      return runGate === undefined ? { final: true, messages: [{ role: "assistant", content: "done" }] } : runGate.promise;
    },
    async close(): Promise<void> { this.closeCalls += 1; },
  };
}

type Factory = (request: OpenGenerationRequest) => Promise<ChildGeneration>;

interface Harness {
  cwd: string;
  runtime: ReturnType<typeof createSubagentRuntime>;
  requests: OpenGenerationRequest[];
  generations: FakeGeneration[];
  auditLines: () => AnyRecord[];
}

function setup(opts: { maxActive?: number; spawnLimit?: number; closeTimeoutMs?: number; factory?: Factory; instant?: boolean } = {}): Harness {
  const cwd = mkdtempSync(join(tmpdir(), "astro-subagent-runtime-"));
  const auditor = new Auditor(join(cwd, "audit.jsonl"));
  const requests: OpenGenerationRequest[] = [];
  const generations: FakeGeneration[] = [];
  const factory: Factory = opts.factory ?? ((request) => {
    requests.push(request);
    const generation = fakeGeneration(opts.instant ?? false);
    generations.push(generation);
    return Promise.resolve(generation);
  });
  const deps: SubagentRuntimeDeps = {
    auditor,
    maxActive: opts.maxActive ?? 3,
    spawnLimit: opts.spawnLimit ?? 8,
    // A small default budget keeps held runners fast; production defaults to 10s.
    closeTimeoutMs: opts.closeTimeoutMs ?? 25,
    openGeneration: factory,
  };
  return {
    cwd,
    runtime: createSubagentRuntime(deps),
    requests,
    generations,
    auditLines: () => readFileSync(join(cwd, "audit.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as AnyRecord),
  };
}

const PROMPT = "list every file under src with its size";
const CREATE = { agent: "explore", description: "map src", prompt: PROMPT, background: true };
const SNAPSHOT = { run: "r1", agent: "plan", cwd: "/tmp", allow: ["read_file"], maxSteps: 7 };
const ctx = (cwd: string, extra: AnyRecord = {}) => ({ run: "r1", agent: "plan", cwd, ...extra });
const thrownBy = (operation: () => unknown): unknown => {
  try { operation(); return undefined; } catch (error) { return error; }
};

describe("subagent runtime admission (#696, spec §4)", () => {
  test("cap three without spawn.parallel: two held workers in flight, both running, third refused", async () => {
    const h = setup({ maxActive: 3, spawnLimit: 8 });
    const delivered: SubagentResult[] = [];
    const parent = h.runtime.openParent({ parentSessionID: "p1", deliver: (o) => delivered.push(o) });

    const first = await parent.execute({ ...CREATE }, ctx(h.cwd, { snapshot: SNAPSHOT }));
    const second = await parent.execute({ ...CREATE, description: "second" }, ctx(h.cwd, { snapshot: SNAPSHOT }));
    expect(first).toMatchObject({ isError: false, status: "running", generation: 1 });
    expect(second).toMatchObject({ isError: false, status: "running", generation: 1 });
    expect((first as AnyRecord).sessionID).not.toBe((second as AnyRecord).sessionID);
    // Both workers started and stay held: in flight before either is released.
    expect(h.generations.map((g) => g.runCalls)).toEqual([1, 1]);

    const third = await parent.execute({ ...CREATE, description: "third" }, ctx(h.cwd, { snapshot: SNAPSHOT }));
    expect(third).toMatchObject({ isError: true, code: "spawn_limit_exceeded", status: "failed" });
    expect(third).not.toHaveProperty("sessionID");
    expect(h.requests).toHaveLength(2);

    // Settling frees the root slots (not the spawn count): a new admission fits.
    h.generations[0]!.runGate!.resolve({ final: true, messages: [] });
    h.generations[1]!.runGate!.resolve({ final: true, messages: [] });
    await flush();
    expect(delivered).toHaveLength(2);
    expect(delivered.every((o) => o.isError === false && o.status === "completed")).toBe(true);

    const fourth = await parent.execute({ ...CREATE, description: "fourth" }, ctx(h.cwd, { snapshot: SNAPSHOT }));
    expect(fourth).toMatchObject({ isError: false, status: "running" });
    h.generations[2]!.runGate!.resolve({ final: true, messages: [] });
    await flush();
    await h.runtime.close();
  });

  test("observer is installed before start: fast completion is still delivered exactly once", async () => {
    const h = setup({ instant: true });
    const delivered: SubagentResult[] = [];
    const parent = h.runtime.openParent({ parentSessionID: "p1", deliver: (o) => delivered.push(o) });
    const result = await parent.execute({ ...CREATE }, ctx(h.cwd, { snapshot: SNAPSHOT }));
    expect(result).toMatchObject({ isError: false, status: "running" });
    expect(h.generations[0]!.runCalls).toBe(1); // the worker started in background
    await flush();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({ isError: false, status: "completed", generation: 1, sessionID: (result as AnyRecord).sessionID });
    await h.runtime.close();
  });

  test("identities and admission request shape", async () => {
    const h = setup();
    const parent = h.runtime.openParent({ parentSessionID: "p1", deliver: () => {} });
    const a = await parent.execute({ ...CREATE }, ctx(h.cwd, { snapshot: SNAPSHOT }));
    const b = await parent.execute({ ...CREATE, description: "b" }, ctx(h.cwd, { snapshot: SNAPSHOT }));
    expect(h.requests).toHaveLength(2);
    const [ra, rb] = h.requests;
    expect(ra!.snapshot).toEqual(SNAPSHOT);
    expect(ra!.childSessionID).toBe((a as AnyRecord).sessionID as string);
    expect(ra!.generation).toBe(1);
    expect(ra!.agent).toBe("explore");
    expect(ra!.description).toBe("map src");
    expect(ra!.promptHash).toBe(sha256(PROMPT));
    expect(ra!.promptHash).not.toContain(PROMPT);
    expect(ra!.signal).toBeInstanceOf(AbortSignal);
    expect(ra!.resume).toBeUndefined();
    expect(ra!.executionRunID).not.toBe(rb!.executionRunID);
    expect(ra!.agentExecutionID).not.toBe(rb!.agentExecutionID);
    const ids: string[] = [ra!.executionRunID, ra!.agentExecutionID, (a as AnyRecord).sessionID as string, (b as AnyRecord).sessionID as string];
    for (const id of ids) expect(id.length).toBeLessThanOrEqual(SUBAGENT_LIMITS.idMaxChars);
    await h.runtime.close();
  });

  test("admission request carries the owning parent epoch ID for approval routing (#770/#805)", async () => {
    const h = setup();
    const parent = h.runtime.openParent({ parentSessionID: "p1", deliver: () => {} });
    const created = await parent.execute({ ...CREATE }, ctx(h.cwd, { snapshot: SNAPSHOT }));
    expect(created).toMatchObject({ isError: false, status: "running" });
    expect(h.requests).toHaveLength(1);
    expect(h.requests[0]).toMatchObject({ parentSessionID: "p1" });
    await h.runtime.close();
  });

  test("root cap is parent-inclusive across parents; spawn cap is per run and survives settlement", async () => {
    const h = setup({ maxActive: 3, spawnLimit: 2 });
    const p1 = h.runtime.openParent({ parentSessionID: "p1", deliver: () => {} });
    const p2 = h.runtime.openParent({ parentSessionID: "p2", deliver: () => {} });

    const a = await p1.execute({ ...CREATE }, ctx(h.cwd, { snapshot: SNAPSHOT }));
    expect(a).toMatchObject({ isError: false, status: "running" });
    // Two open parents + one child already fill maxActive 3.
    const b = await p2.execute({ ...CREATE }, ctx(h.cwd, { snapshot: SNAPSHOT }));
    expect(b).toMatchObject({ isError: true, code: "spawn_limit_exceeded" });

    h.generations[0]!.runGate!.resolve({ final: true, messages: [] });
    await flush();
    // Root slot freed, spawn count still 1 of 2 → p2 can admit now.
    const c = await p2.execute({ ...CREATE }, ctx(h.cwd, { snapshot: SNAPSHOT }));
    expect(c).toMatchObject({ isError: false, status: "running" });
    h.generations[1]!.runGate!.resolve({ final: true, messages: [] });
    await flush();
    // Spawn cap 2 reached and NOT released by settlement → next create refused.
    const d = await p1.execute({ ...CREATE, description: "d" }, ctx(h.cwd, { snapshot: SNAPSHOT }));
    expect(d).toMatchObject({ isError: true, code: "spawn_limit_exceeded" });
    await h.runtime.close();
  });

  test("audit is hash-only: the prompt is never persisted, promptHash is recorded", async () => {
    // maxActive 2 = parent + one child and spawnLimit 1: the first create is
    // admitted, the second is refused — both events must be audited hash-only.
    const h = setup({ maxActive: 2, spawnLimit: 1 });
    const parent = h.runtime.openParent({ parentSessionID: "p1", deliver: () => {} });
    const secretPrompt = `PROMPT_CANARY_${randomUUID()} list files`;
    await parent.execute({ ...CREATE, prompt: secretPrompt }, ctx(h.cwd, { snapshot: SNAPSHOT }));
    await parent.execute({ ...CREATE, description: "refused", prompt: secretPrompt }, ctx(h.cwd, { snapshot: SNAPSHOT }));
    const raw = JSON.stringify(h.auditLines());
    expect(raw).not.toContain(secretPrompt);
    expect(raw).not.toContain(PROMPT);
    const admitted = h.auditLines().find((l) => l.tipo === "subagent.admitted");
    // The audit sanitizer preserves a SHA-256 digest only under the `hash` key.
    expect((admitted?.payload as AnyRecord)?.hash).toBe(sha256(secretPrompt));
    const refused = h.auditLines().find((l) => l.tipo === "subagent.refused");
    expect((refused?.payload as AnyRecord)?.code).toBe("spawn_limit_exceeded");
    await h.runtime.close();
  });

  test("failed admission rolls back every reservation: no handle, no observer, no start", async () => {
    let calls = 0;
    let h!: Harness;
    h = setup({
      maxActive: 2,
      spawnLimit: 1,
      factory: (request) => {
        calls += 1;
        if (calls === 1) return Promise.reject(new Error("no account available"));
        return Promise.resolve().then(() => {
          h.requests.push(request);
          const generation = fakeGeneration();
          h.generations.push(generation);
          return generation;
        });
      },
    });
    const delivered: SubagentResult[] = [];
    const parent = h.runtime.openParent({ parentSessionID: "p1", deliver: (o) => delivered.push(o) });

    const failed = await parent.execute({ ...CREATE }, ctx(h.cwd, { snapshot: SNAPSHOT }));
    expect(failed).toMatchObject({ isError: true, status: "failed" });
    expect(failed).not.toHaveProperty("sessionID");
    expect(h.generations).toHaveLength(0);
    expect(delivered).toHaveLength(0);

    // maxActive 2 = parent + one child and spawnLimit 1: both reservations were
    // released by the rollback, so the retry is admitted.
    const retry = await parent.execute({ ...CREATE }, ctx(h.cwd, { snapshot: SNAPSHOT }));
    expect(retry).toMatchObject({ isError: false, status: "running" });
    expect(h.generations).toHaveLength(1);
    expect(h.generations[0]!.runCalls).toBe(1);
    h.generations[0]!.runGate!.resolve({ final: true, messages: [] });
    await flush();
    expect(delivered).toHaveLength(1);
    await h.runtime.close();
  });

  test("no start after close at any boundary", async () => {
    // (a) runtime closed before the call: the factory is never invoked.
    const h1 = setup();
    const p1 = h1.runtime.openParent({ parentSessionID: "p1", deliver: () => {} });
    await h1.runtime.close();
    const afterClose = await p1.execute({ ...CREATE }, ctx(h1.cwd, { snapshot: SNAPSHOT }));
    expect(afterClose).toMatchObject({ isError: true, code: "session_missing" });
    expect(h1.requests).toHaveLength(0);

    // (b) close while the admission is suspended: when the factory resolves, the
    // generation is closed, never started, and the signal was aborted.
    let h2!: Harness;
    const factoryGate = gate<ChildGeneration>();
    h2 = setup({ factory: (request) => { h2.requests.push(request); return factoryGate.promise; } });
    const p2 = h2.runtime.openParent({ parentSessionID: "p1", deliver: () => {} });
    const pending = p2.execute({ ...CREATE }, ctx(h2.cwd, { snapshot: SNAPSHOT }));
    await flush();
    const closing = h2.runtime.close();
    const generation = fakeGeneration();
    factoryGate.resolve(generation);
    const result = await pending;
    await closing;
    await flush(); // the late factory resolution is closed on a microtask
    expect(result).toMatchObject({ isError: true, code: "close_timeout" });
    expect(h2.requests[0]!.signal.aborted).toBe(true);
    expect(generation.runCalls).toBe(0);
    expect(generation.closeCalls).toBe(1);

    // (c) the factory itself closes the runtime before returning: same boundary.
    let h3!: Harness;
    h3 = setup({ factory: async (request) => { h3.requests.push(request); await h3.runtime.close(); return fakeGeneration(); } });
    const p3 = h3.runtime.openParent({ parentSessionID: "p1", deliver: () => {} });
    const r3 = await p3.execute({ ...CREATE }, ctx(h3.cwd, { snapshot: SNAPSHOT }));
    expect(r3).toMatchObject({ isError: true, code: "close_timeout" });
    expect(h3.generations).toHaveLength(0);
  });

  test("admission-lifetime signal: aborting the call while suspended rolls back without starting", async () => {
    let h!: Harness;
    const factoryGate = gate<ChildGeneration>();
    h = setup({ maxActive: 3, factory: (request) => { h.requests.push(request); return factoryGate.promise; } });
    const parent = h.runtime.openParent({ parentSessionID: "p1", deliver: () => {} });
    const ac = new AbortController();
    const pending = parent.execute({ ...CREATE }, ctx(h.cwd, { snapshot: SNAPSHOT, signal: ac.signal }));
    await flush();
    ac.abort();
    const aborted = await pending;
    expect(aborted).toMatchObject({ isError: true, code: "foreground_timeout" });
    expect(h.requests[0]!.signal.aborted).toBe(true);
    // The late factory resolution must not start the worker.
    const late = fakeGeneration();
    factoryGate.resolve(late);
    await flush();
    expect(late.runCalls).toBe(0);
    expect(late.closeCalls).toBe(1);
    // Reservations released: a fresh create on the same parent is admitted.
    const again = await parent.execute({ ...CREATE, description: "again" }, ctx(h.cwd, { snapshot: SNAPSHOT }));
    expect(again).toMatchObject({ isError: false, status: "running" });
    await h.runtime.close();
  });

  test("close is idempotent, cancels controllers, closes generations and reports close_timeout when bounded", async () => {
    const h = setup({ closeTimeoutMs: 20 });
    const delivered: SubagentResult[] = [];
    const parent = h.runtime.openParent({ parentSessionID: "p1", deliver: (o) => delivered.push(o) });
    await parent.execute({ ...CREATE }, ctx(h.cwd, { snapshot: SNAPSHOT }));
    const generation = h.generations[0]!;
    generation.close = async () => { await new Promise((r) => setTimeout(r, 500)); };

    await h.runtime.close();
    await h.runtime.close(); // idempotent: resolves again, does no extra work
    expect(h.requests[0]!.signal.aborted).toBe(true);
    expect(generation.runCalls).toBe(1); // already running; close never starts new work
    const closeEvents = h.auditLines().filter((l) => l.tipo === "subagent.close");
    expect(closeEvents.some((l) => (l.payload as AnyRecord)?.code === "close_timeout")).toBe(true);

    const after = await parent.execute({ ...CREATE }, ctx(h.cwd, { snapshot: SNAPSHOT }));
    expect(after).toMatchObject({ isError: true, code: "session_missing" });
    expect(h.requests).toHaveLength(1);
  });

  test("synchronous factory throw returns a classified refusal and rolls back (retry admitted)", async () => {
    let calls = 0;
    let h!: Harness;
    h = setup({
      maxActive: 2,
      spawnLimit: 1,
      factory: (request) => {
        calls += 1;
        if (calls === 1) throw new Error("sync factory failure");
        h.requests.push(request);
        const generation = fakeGeneration();
        h.generations.push(generation);
        return Promise.resolve(generation);
      },
    });
    const parent = h.runtime.openParent({ parentSessionID: "p1", deliver: () => {} });
    // Must resolve with a classified refusal, never reject out of execute().
    const first = await parent.execute({ ...CREATE }, ctx(h.cwd, { snapshot: SNAPSHOT }));
    expect(first).toMatchObject({ isError: true, code: "child_failed" });
    expect(first).not.toHaveProperty("sessionID");
    // The raw factory message must never escape into the refusal (I-03).
    expect(JSON.stringify(first)).not.toContain("sync factory failure");
    const retry = await parent.execute({ ...CREATE }, ctx(h.cwd, { snapshot: SNAPSHOT }));
    expect(retry).toMatchObject({ isError: false, status: "running" });
    expect(calls).toBe(2);
    h.generations[0]!.runGate!.resolve({ final: true, messages: [] });
    await flush();
    await h.runtime.close();
  });

  test("asynchronous factory rejection maps to child_failed, not close_timeout", async () => {
    let calls = 0;
    let h!: Harness;
    h = setup({
      maxActive: 2,
      spawnLimit: 1,
      factory: (request) => {
        calls += 1;
        if (calls === 1) return Promise.reject(new Error("async factory failure"));
        h.requests.push(request);
        const generation = fakeGeneration();
        h.generations.push(generation);
        return Promise.resolve(generation);
      },
    });
    const parent = h.runtime.openParent({ parentSessionID: "p1", deliver: () => {} });
    const first = await parent.execute({ ...CREATE }, ctx(h.cwd, { snapshot: SNAPSHOT }));
    expect(first).toMatchObject({ isError: true, code: "child_failed" });
    expect(JSON.stringify(first)).not.toContain("async factory failure");
    const retry = await parent.execute({ ...CREATE }, ctx(h.cwd, { snapshot: SNAPSHOT }));
    expect(retry).toMatchObject({ isError: false, status: "running" });
    expect(calls).toBe(2);
    h.generations[0]!.runGate!.resolve({ final: true, messages: [] });
    await flush();
    await h.runtime.close();
  });

  test("closing during the admission audit never starts the worker", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "astro-subagent-runtime-"));
    let runtimeRef: ReturnType<typeof createSubagentRuntime> | undefined;
    const auditor = new Auditor(join(cwd, "audit.jsonl"), {
      onEvent: (event) => { if (event.tipo === "subagent.admitted") void runtimeRef?.close(); },
    });
    const generations: FakeGeneration[] = [];
    const deps: SubagentRuntimeDeps = {
      auditor,
      maxActive: 3,
      spawnLimit: 8,
      closeTimeoutMs: 20,
      openGeneration: () => { const generation = fakeGeneration(); generations.push(generation); return Promise.resolve(generation); },
    };
    const runtime = createSubagentRuntime(deps);
    runtimeRef = runtime;
    const parent = runtime.openParent({ parentSessionID: "p1", deliver: () => {} });
    const result = await parent.execute({ ...CREATE }, ctx(cwd, { snapshot: SNAPSHOT }));
    // The close lands between registration/audit and start: rollback, no start.
    expect(result).toMatchObject({ isError: true, code: "close_timeout" });
    expect(generations[0]!.runCalls).toBe(0);
    expect(generations[0]!.closeCalls).toBe(1);
  });

  test("duplicate open parent IDs are invalid before reservation and preserve root accounting", async () => {
    const h = setup({ maxActive: 2 });
    const parent = h.runtime.openParent({ parentSessionID: "p1", deliver: () => {} });
    const duplicate = thrownBy(() => h.runtime.openParent({ parentSessionID: "p1", deliver: () => {} }));
    const created = await parent.execute({ ...CREATE }, ctx(h.cwd, { snapshot: SNAPSHOT }));
    await h.runtime.close();
    expect(duplicate).toMatchObject({ name: "SubagentRuntimeRefusedError", code: "invalid_request" });
    expect(created).toMatchObject({ isError: false, status: "running" });
    expect(h.requests).toHaveLength(1);
  });

  test("an epoch ID stays closed during bounded cleanup and reopens only after map removal", async () => {
    const h = setup({ maxActive: 3, closeTimeoutMs: 20 });
    const first = h.runtime.openParent({ parentSessionID: "p1", deliver: () => {} });
    await first.execute({ ...CREATE }, ctx(h.cwd, { snapshot: SNAPSHOT }));
    // fakeGeneration ignores abort: cleanup reaches its bounded close path.
    const closing = first.close();
    const duringClose = thrownBy(() => h.runtime.openParent({ parentSessionID: "p1", deliver: () => {} }));
    await closing;
    const reopened = h.runtime.openParent({ parentSessionID: "p1", deliver: () => {} });
    const created = await reopened.execute({ ...CREATE, description: "after cleanup" }, ctx(h.cwd, { snapshot: SNAPSHOT }));
    await h.runtime.close();
    expect(duringClose).toMatchObject({ name: "SubagentRuntimeRefusedError", code: "invalid_request" });
    expect(created).toMatchObject({ isError: false, status: "running" });
    expect(h.generations).toHaveLength(2);
    expect(h.generations.map((generation) => generation.closeCalls)).toEqual([1, 1]);
  });

  test("reentrant parent close closes once and releases the epoch slot once", async () => {
    let h!: Harness;
    let parentRef!: ReturnType<Harness["runtime"]["openParent"]>;
    h = setup({
      maxActive: 2,
      spawnLimit: 8,
      closeTimeoutMs: 20,
      factory: (request) => {
        h.requests.push(request);
        const generation = fakeGeneration();
        h.generations.push(generation);
        // Reentrant close triggered by the admission signal itself.
        request.signal.addEventListener("abort", () => { void parentRef.close(); }, { once: true });
        return Promise.resolve(generation);
      },
    });
    parentRef = h.runtime.openParent({ parentSessionID: "p1", deliver: () => {} });
    await parentRef.execute({ ...CREATE }, ctx(h.cwd, { snapshot: SNAPSHOT }));
    await parentRef.close();
    expect(h.generations[0]!.closeCalls).toBe(1);
    // Cap 2 with the child still non-settled: exactly one slot is free, so one
    // replacement epoch fits and the next one is refused.
    const replacement = h.runtime.openParent({ parentSessionID: "p2", deliver: () => {} });
    expect(() => h.runtime.openParent({ parentSessionID: "p3", deliver: () => {} })).toThrow();
    await replacement.close();
    await h.runtime.close();
  });

  test("late settlement after parent close releases the slot but never delivers", async () => {
    const h = setup({ maxActive: 3, spawnLimit: 8, closeTimeoutMs: 20 });
    const delivered: SubagentResult[] = [];
    const parent = h.runtime.openParent({ parentSessionID: "p1", deliver: (o) => delivered.push(o) });
    await parent.execute({ ...CREATE }, ctx(h.cwd, { snapshot: SNAPSHOT }));
    // Bounded close resolves while the runner is still held; the epoch is closed.
    await parent.close();
    h.generations[0]!.runGate!.resolve({ final: true, messages: [] });
    await flush();
    expect(delivered).toHaveLength(0);
    await h.runtime.close();
  });

  test("runtime close suppresses a wake completed by the closing abort", async () => {
    let h!: Harness;
    h = setup({
      factory: (request) => {
        h.requests.push(request);
        const generation = fakeGeneration();
        // Return the gate directly: an async wrapper adds enough microtasks to
        // hide the close/observer race this test must expose.
        generation.run = () => {
          generation.runCalls += 1;
          return generation.runGate!.promise;
        };
        // The provider settles from its cancellation hook while runtime.close()
        // is still before parent-epoch closure.
        request.signal.addEventListener("abort", () => {
          generation.runGate!.resolve({ final: true, messages: [] });
        }, { once: true });
        h.generations.push(generation);
        return Promise.resolve(generation);
      },
    });
    const delivered: SubagentResult[] = [];
    const parent = h.runtime.openParent({ parentSessionID: "p1", deliver: (o) => delivered.push(o) });
    await parent.execute({ ...CREATE }, ctx(h.cwd, { snapshot: SNAPSHOT }));
    await h.runtime.close();
    expect(delivered).toHaveLength(0);
  });

  test("a synchronously throwing late close is contained", async () => {
    let h!: Harness;
    const factoryGate = gate<ChildGeneration>();
    h = setup({ factory: (request) => { h.requests.push(request); return factoryGate.promise; } });
    const parent = h.runtime.openParent({ parentSessionID: "p1", deliver: () => {} });
    const ac = new AbortController();
    const pending = parent.execute({ ...CREATE }, ctx(h.cwd, { snapshot: SNAPSHOT, signal: ac.signal }));
    await flush();
    ac.abort();
    const aborted = await pending;
    expect(aborted).toMatchObject({ isError: true, code: "foreground_timeout" });
    const late = fakeGeneration();
    late.close = () => { throw new Error("LATE_CLOSE_SECRET_CANARY"); };
    factoryGate.resolve(late);
    // The buggy runtime printed the canary in an unhandled rejection and exited 1.
    await flush();
    expect(late.runCalls).toBe(0);
    await h.runtime.close();
  });

  test("parent close cancels only its own children", async () => {
    // Cap 5: two parent epochs + two children + one later admission all fit.
    const h = setup({ maxActive: 5, spawnLimit: 8, closeTimeoutMs: 25 });
    const p1 = h.runtime.openParent({ parentSessionID: "p1", deliver: () => {} });
    const p2 = h.runtime.openParent({ parentSessionID: "p2", deliver: () => {} });
    await p1.execute({ ...CREATE }, ctx(h.cwd, { snapshot: SNAPSHOT }));
    await p2.execute({ ...CREATE }, ctx(h.cwd, { snapshot: SNAPSHOT }));

    await p1.close();
    expect(h.requests[0]!.signal.aborted).toBe(true);
    expect(h.requests[1]!.signal.aborted).toBe(false);
    expect(h.generations[0]!.closeCalls).toBe(1);
    expect(h.generations[1]!.closeCalls).toBe(0);

    const refused = await p1.execute({ ...CREATE, description: "late" }, ctx(h.cwd, { snapshot: SNAPSHOT }));
    expect(refused).toMatchObject({ isError: true, code: "session_missing" });
    const alive = await p2.execute({ ...CREATE, description: "alive" }, ctx(h.cwd, { snapshot: SNAPSHOT }));
    expect(alive).toMatchObject({ isError: false, status: "running" });
    await h.runtime.close();
  });
});
