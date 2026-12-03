import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auditor } from "../src/audit";
import { CallJournal, callId } from "../src/call-id";
import { createApprovalBridge } from "../src/tui/approvals";
import { ConfigError, validateConfig } from "../src/core/config";
import { PermissionPendingError, type PermissionApproval, type PermissionMode } from "../src/permissions";
import { ToolExecutor, type ToolApprover } from "../src/tools/executor";
import type { Tool } from "../src/tools/types";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Espera até `ms`; usado para provar que um `await` que não volta não é esperado. */
function settledWithin<T>(promise: Promise<T>, ms: number): Promise<T | "ainda-pendente"> {
  return Promise.race([promise, sleep(ms).then(() => "ainda-pendente" as const)]);
}

const call = { id: "c1", name: "write_probe", arguments: "{}" };

function probeTool(onRun: () => void): Tool {
  return {
    manifest: {
      name: "write_probe",
      description: "teste",
      parameters: { type: "object", properties: {} },
      risk: "low",
      permission: "write",
      class: "edit",
      timeoutMs: 5_000,
      retryable: false,
      idempotent: false,
      sideEffects: "filesystem",
    },
    async execute() {
      onRun();
      return { output: "ok" };
    },
  };
}

/** Aprovador que só responde no fim da janela: simula humano que não respondeu. */
function lateApprover(delayMs: number, answer: PermissionApproval = true): () => Promise<PermissionApproval> {
  return async () => {
    await sleep(delayMs);
    return answer;
  };
}

function setup(
  approve: ToolApprover,
  approvalTimeoutMs: number,
): { cwd: string; audit: Auditor; executor: ToolExecutor; ran: () => boolean } {
  const cwd = mkdtempSync(join(tmpdir(), "astro-approval-timeout-"));
  const audit = new Auditor(join(cwd, "audit.jsonl"));
  let ran = false;
  const executor = new ToolExecutor({
    tools: [probeTool(() => {
      ran = true;
    })],
    allow: ["write_probe"],
    audit,
    permissionMode: "ask" as PermissionMode,
    approveTool: approve,
    approvalTimeoutMs,
  });
  return { cwd, audit, executor, ran: () => ran };
}

describe("espera de aprovação tem limite e é cancelável (#526)", () => {
  test("o gate marca a espera como expirada e informa o limite ao aprovador", async () => {
    let captured: { timedOut?: boolean; timeoutMs?: number } | undefined;
    const slow = async (
      _request: unknown,
      wait?: { timedOut?: boolean; timeoutMs?: number },
    ): Promise<PermissionApproval> => {
      captured = wait;
      await sleep(200);
      return true;
    };
    const { cwd, executor } = setup(slow, 20);
    const result = await executor.run({ cwd, run: "r-wait", agent: "a" }, call);
    expect(result.isError).toBe(true);
    // O aprovador recebe o mesmo objeto: depois do abort ele já vê motivo e limite.
    expect(captured?.timedOut).toBe(true);
    expect(captured?.timeoutMs).toBe(20);
  });
  test("expira a espera e recusa a tool sem esperar o aprovador", async () => {
    const { cwd, audit, executor, ran } = setup(lateApprover(1_500), 20);

    const result = await settledWithin(
      executor.run({ cwd, run: "r1", agent: "a" }, call),
      5_000,
    );

    expect(result).not.toBe("ainda-pendente");
    if (result === "ainda-pendente") return;
    expect(ran()).toBe(false);
    expect(result.isError).toBe(true);
    expect(result.output).toContain("expired approval");
    const timedOut = audit.readAll().filter((entry) => entry.tipo === "permission.timed_out");
    expect(timedOut).toHaveLength(1);
    expect(timedOut[0]!.payload).toMatchObject({
      name: "write_probe",
      action: "edit",
      mode: "ask",
      timeoutMs: 20,
    });
    // A expiração também é um deny no fluxo canônico (D-24), não só um evento próprio.
    const decisions = audit.readAll().filter((entry) => entry.tipo === "permission.decision");
    expect(decisions.at(-1)!.payload).toMatchObject({ decision: "deny", action: "edit", mode: "ask" });
  });

  test("aprovador que responde antes do teto não vira deny", async () => {
    const { cwd, executor, ran } = setup(lateApprover(5), 1_000);

    const result = await executor.run({ cwd, run: "r1", agent: "a" }, call);

    expect(result.isError).toBeFalsy();
    expect(ran()).toBe(true);
  });

  test("sem approvalTimeoutMs o executor usa o default de 300000", () => {
    const cwd = mkdtempSync(join(tmpdir(), "astro-approval-default-"));
    const executor = new ToolExecutor({
      tools: [probeTool(() => {})],
      allow: ["write_probe"],
      audit: new Auditor(join(cwd, "audit.jsonl")),
      permissionMode: "ask" as PermissionMode,
      approveTool: () => true,
    });

    expect(executor.approvalTimeoutMs).toBe(300_000);
  });

  test("cancelling the run interrupts the pending approval right away", async () => {
    // Aprovador só responderia em 10 s: o abort tem de vencer bem antes disso.
    const { cwd, audit, executor } = setup(lateApprover(10_000), 60_000);
    const controller = new AbortController();
    const startedAt = Date.now();
    setTimeout(() => controller.abort(), 20);

    const result = await settledWithin(
      executor.run({ cwd, run: "r1", agent: "a", signal: controller.signal }, call),
      15_000,
    );

    expect(result).not.toBe("ainda-pendente");
    if (result === "ainda-pendente") return;
    expect(result.isError).toBe(true);
    expect(result.output).toBe('cancelled: the tool "write_probe" was interrupted');
    // Bem abaixo dos 10 s do aprovador e do guard: abort venceu, não esperou.
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(audit.readAll().filter((entry) => entry.tipo === "permission.timed_out")).toHaveLength(0);
  });

  test("approvalTimeoutMs 0 desliga o limite e a aprovação lenta vale", async () => {
    const { cwd, executor, ran } = setup(lateApprover(30), 0);

    const result = await settledWithin(
      executor.run({ cwd, run: "r1", agent: "a" }, call),
      5_000,
    );

    expect(result).not.toBe("ainda-pendente");
    if (result === "ainda-pendente") return;
    expect(result.isError).toBeFalsy();
    expect(ran()).toBe(true);
  });

  test("a ponte de aprovação descarta a pergunta pendente quando o sinal aborta", async () => {
    const bridge = createApprovalBridge();
    const seen: unknown[] = [];
    bridge.subscribe((question) => seen.push(question));
    const controller = new AbortController();

    const pending = bridge.approveTool(
      { name: "write_probe", action: "edit", mode: "ask" },
      { signal: controller.signal },
    );
    expect(bridge.current()).toBeDefined();

    controller.abort();

    const outcome = await settledWithin(Promise.resolve(pending), 5_000);
    expect(outcome).toBe(false); // abortar resolve como negação
    expect(bridge.current()).toBeUndefined();
    expect(seen.at(-1)).toBeUndefined();
  });
});

describe("concurrent approval routing keys (#770, spec §5)", () => {
  const markerTool = (marker: string): Tool => ({
    manifest: {
      name: "write_probe", description: "teste", parameters: { type: "object", properties: {} },
      risk: "low", permission: "write", class: "edit", timeoutMs: 5_000,
      retryable: false, idempotent: false, sideEffects: "filesystem",
    },
    approvalDetail: () => ({ kind: "command", value: marker }),
    async execute() {
      return { output: "ok" };
    },
  });

  test("the executor builds the full key from the context scope and passes it to the approver", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "astro-approval-key-"));
    const audit = new Auditor(join(cwd, "audit.jsonl"));
    let seenKey: unknown;
    const executor = new ToolExecutor({
      tools: [probeTool(() => {})],
      allow: ["write_probe"],
      audit,
      permissionMode: "ask" as PermissionMode,
      approveTool: (_request, _wait, key) => {
        seenKey = key;
        return true;
      },
    });
    const done = await executor.run(
      { cwd, run: "r1", agent: "a", approvalScope: { parentSessionID: "parent-1", childSessionID: "sub-1", generation: 2 } },
      call,
    );
    expect(done.isError).toBeFalsy();
    expect(seenKey).toEqual({
      parentSessionID: "parent-1", childSessionID: "sub-1", generation: 2,
      run: "r1", agent: "a", callId: "c1",
    });
  });

  test("foreground key falls back to the run as parent and uses the journal callId", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "astro-approval-key-"));
    const audit = new Auditor(join(cwd, "audit.jsonl"));
    let seenKey: Record<string, unknown> | undefined;
    const executor = new ToolExecutor({
      tools: [probeTool(() => {})],
      allow: ["write_probe"],
      audit,
      permissionMode: "ask" as PermissionMode,
      approveTool: (_request, _wait, key) => {
        seenKey = key as unknown as Record<string, unknown>;
        return true;
      },
    });
    await executor.run({ cwd, run: "r9", agent: "a", step: 3, journal: new CallJournal() }, call);
    expect(seenKey).toEqual({ parentSessionID: "r9", run: "r9", agent: "a", callId: callId("r9", 3, call) });
    expect(seenKey).not.toHaveProperty("childSessionID");
    expect(seenKey).not.toHaveProperty("generation");
  });

  test("two concurrent approvals hold their runners and settle by key; late answers are discarded", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "astro-approval-conc-"));
    const audit = new Auditor(join(cwd, "audit.jsonl"));
    const bridge = createApprovalBridge();
    const ran = new Set<string>();
    const tool: Tool = {
      manifest: {
        name: "write_probe", description: "teste", parameters: { type: "object", properties: {} },
        risk: "low", permission: "write", class: "edit", timeoutMs: 5_000,
        retryable: false, idempotent: false, sideEffects: "filesystem",
      },
      async execute(_input, ctx) {
        ran.add(ctx.run);
        return { output: "ok" };
      },
    };
    const executor = new ToolExecutor({
      tools: [tool],
      allow: ["write_probe"],
      audit,
      permissionMode: "ask" as PermissionMode,
      approveTool: bridge.approveTool,
      approvalTimeoutMs: 60_000,
    });
    const first = executor.run({ cwd, run: "r1", agent: "a" }, { id: "c1", name: "write_probe", arguments: "{}" });
    const second = executor.run(
      { cwd, run: "r2", agent: "b", approvalScope: { parentSessionID: "p1", childSessionID: "sub-1", generation: 1 } },
      { id: "c2", name: "write_probe", arguments: "{}" },
    );
    await sleep(20);
    expect(bridge.pending()).toHaveLength(2);
    const keys = bridge.pending().map((q) => q.key);
    expect(keys[0]).toMatchObject({ parentSessionID: "r1", run: "r1", agent: "a", callId: "c1" });
    expect(keys[1]).toMatchObject({ parentSessionID: "p1", childSessionID: "sub-1", generation: 1, run: "r2", agent: "b", callId: "c2" });

    // Answer the child out of order: only its runner settles.
    bridge.answer("s", keys[1]);
    const secondResult = await second;
    expect(secondResult.isError).toBeFalsy();
    expect(ran.has("r2")).toBe(true);
    // The foreground runner is retained until its own decision or timeout.
    expect(await settledWithin(first, 50)).toBe("ainda-pendente");
    expect(ran.has("r1")).toBe(false);

    bridge.answer("n"); // FIFO head denied
    const firstResult = await first;
    expect(firstResult.isError).toBe(true);
    expect(ran.has("r1")).toBe(false);

    // A late response for the already-settled child key resolves nothing.
    bridge.answer("s", keys[1]);
    expect(bridge.pending()).toHaveLength(0);
  });

  test("a timed-out wait leaves the queue and its late answer is discarded", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "astro-approval-late-"));
    const audit = new Auditor(join(cwd, "audit.jsonl"));
    const bridge = createApprovalBridge();
    const executor = new ToolExecutor({
      tools: [probeTool(() => {})],
      allow: ["write_probe"],
      audit,
      permissionMode: "ask" as PermissionMode,
      approveTool: bridge.approveTool,
      approvalTimeoutMs: 30,
    });
    const running = executor.run({ cwd, run: "r1", agent: "a" }, call);
    await sleep(10);
    expect(bridge.pending()).toHaveLength(1);
    const key = bridge.current()!.key!;
    const result = await running;
    expect(result.isError).toBe(true);
    expect(result.output).toContain("expired approval");
    expect(bridge.pending()).toHaveLength(0); // the expired question left the queue
    bridge.answer("s", key); // late UI response: discarded
    expect(bridge.pending()).toHaveLength(0);
  });

  test("approval and pending audit carry only IDs, generation and the callId hash — never the detail (#770)", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "astro-approval-audit-"));
    const auditPath = join(cwd, "audit.jsonl");
    const audit = new Auditor(auditPath);
    const MARKER = "MARKER_COMMAND_7f3a9";
    const scope = { parentSessionID: "parent-1", childSessionID: "sub-1", generation: 2 };

    const denied = new ToolExecutor({
      tools: [markerTool(MARKER)],
      allow: ["write_probe"],
      audit,
      permissionMode: "ask" as PermissionMode,
      approveTool: () => false,
    });
    await denied.run({ cwd, run: "r1", agent: "a", approvalScope: scope }, call);
    const decision = audit.readAll().find((e) => e.tipo === "permission.decision");
    expect(decision?.payload).toMatchObject({
      decision: "deny", callId: "c1",
      parentSessionID: "parent-1", childSessionID: "sub-1", generation: 2,
    });
    expect(readFileSync(auditPath, "utf8")).not.toContain(MARKER);

    const pendingExec = new ToolExecutor({
      tools: [markerTool(MARKER)],
      allow: ["write_probe"],
      audit,
      permissionMode: "ask" as PermissionMode,
      approveTool: () => {
        throw new PermissionPendingError({ name: "write_probe", action: "edit", mode: "ask" });
      },
    });
    await expect(pendingExec.run({ cwd, run: "r2", agent: "a", approvalScope: scope }, call))
      .rejects.toBeInstanceOf(PermissionPendingError);
    const pending = audit.readAll().find((e) => e.tipo === "permission.pending");
    expect(pending?.payload).toMatchObject({
      callId: "c1", parentSessionID: "parent-1", childSessionID: "sub-1", generation: 2,
    });
    expect(readFileSync(auditPath, "utf8")).not.toContain(MARKER);
  });
});

describe("config de permissions.approvalTimeoutMs (#526)", () => {
  const base = {
    providers: { p: { kind: "openai-compat", baseUrl: "https://p.example/v1", credentialRef: "KEY" } },
    models: [{ provider: "p", id: "m1", tags: ["writing-code"], context: 8192 }],
    agent: { model: "p/m1", maxSteps: 2, tools: ["read_file"] },
    paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
  };

  test("aceita ausente, 0 e inteiro positivo; rejeita negativo, fração e não-número", () => {
    expect(validateConfig(structuredClone(base)).permissions).toEqual({ mode: "ask" });
    expect(validateConfig({ ...structuredClone(base), permissions: { approvalTimeoutMs: 0 } }).permissions)
      .toEqual({ mode: "ask", approvalTimeoutMs: 0 });
    expect(validateConfig({ ...structuredClone(base), permissions: { approvalTimeoutMs: 15_000 } }).permissions)
      .toEqual({ mode: "ask", approvalTimeoutMs: 15_000 });
    expect(() => validateConfig({ ...structuredClone(base), permissions: { approvalTimeoutMs: -1 } }))
      .toThrow(ConfigError);
    expect(() => validateConfig({ ...structuredClone(base), permissions: { approvalTimeoutMs: 1.5 } }))
      .toThrow(ConfigError);
    expect(() => validateConfig({ ...structuredClone(base), permissions: { approvalTimeoutMs: "300000" } }))
      .toThrow(ConfigError);
  });
});
