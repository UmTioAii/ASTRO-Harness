import { describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Auditor } from "../src/audit";
import { runTask } from "../src/core/app";
import { BudgetExceededError, budgetStatus, effectiveBudget, enforceBudget, outstandingReservations } from "../src/budget";
import type { BudgetConfig } from "../src/core/config";
import { Ledger } from "../src/ledger";

function ledgerWith(costUsd: number | null): Ledger {
  const dir = mkdtempSync(join(tmpdir(), "astro-budget-enf-"));
  const path = join(dir, "ledger.jsonl");
  appendFileSync(path, `${JSON.stringify({
    schemaVersion: 1, ts: new Date().toISOString(), run: "r1", agent: "a", provider: "p", model: "m",
    credentialRef: "K", quotaDomain: "default", tokensIn: 1, tokensOut: 1, costUsd, kind: "usage", seq: 1,
  })}\n`);
  return new Ledger(path);
}

const budget = (extra: Partial<BudgetConfig> = {}): BudgetConfig =>
  ({ scope: "day", limitUsd: 1, warnAt: 0.8, onExceed: "ask", ...extra });

function base(ledger: Ledger, extra: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "astro-budget-enf-audit-"));
  return {
    budget: budget(), ledger, run: "r1", agent: "coder",
    audit: new Auditor(join(dir, "audit.jsonl")), ...extra,
  };
}

describe("enforcement de budget (F-05, #132 parte 3)", () => {
  test("reserva casa por run+agent; um release de irmão não apaga a reserva maior", () => {
    const ledger = ledgerWith(0);
    ledger.recordBudgetReserved({ run: "r1", agent: "a", reserved: 5 });
    ledger.recordBudgetReserved({ run: "r1", agent: "b", reserved: 1 });
    ledger.recordBudgetReleased({ run: "r1", agent: "b", released: 1 });
    expect(outstandingReservations(ledger)).toBe(5);
  });

  test("ceiling visto só no recheck pós-decisão também audita ceiling_hit", async () => {
    const ledger = ledgerWith(2);
    const opts = base(ledger, {
      budget: budget({ limitUsd: 1, hardCeilingUsd: 100, onExceed: "ask" }),
      reserveUsd: 0.2,
      decide: () => {
        opts.budget.hardCeilingUsd = 0.05;
        return "continue_same";
      },
    });
    await expect(enforceBudget(opts)).rejects.toBeInstanceOf(BudgetExceededError);
    expect(opts.audit.readAll().some((event) => event.tipo === "budget.ceiling_hit")).toBe(true);
    expect(ledger.readAllEntries().some((entry) => entry.kind === "budget" && entry.event === "ceiling_hit")).toBe(true);
  });


  test("reserva de dois agentes soma antes da chamada e não passa do limite", async () => {
    const ledger = ledgerWith(0);
    const first = base(ledger, { budget: budget({ limitUsd: 1, onExceed: "stop" }), run: "r1", agent: "a", reserveUsd: 0.6 });
    const second = base(ledger, { budget: budget({ limitUsd: 1, onExceed: "stop" }), run: "r2", agent: "b", reserveUsd: 0.6 });
    await expect(enforceBudget(first)).resolves.toBe("continue_same");
    await expect(enforceBudget(second)).rejects.toBeInstanceOf(BudgetExceededError);
    expect(ledger.readAllEntries().filter((e) => e.kind === "budget" && e.event === "reserved")).toHaveLength(1);
  });

  test("leitura e reserva acontecem sob o file lock do ledger", async () => {
    const ledger = ledgerWith(0);
    let depth = 0;
    const guarded = new Proxy(ledger, {
      get(target, prop) {
        if (prop === "withFileLock") {
          return (critical: () => unknown, opts?: { failClosed?: boolean }) => {
            depth++;
            try { return target.withFileLock(critical as never, opts); } finally { depth--; }
          };
        }
        if (prop === "readAll" || prop === "readAllEntries") {
          return (...args: unknown[]) => {
            if (depth === 0) throw new Error(`${String(prop)} fora do file lock`);
            return (target[prop] as (...a: unknown[]) => unknown)(...args);
          };
        }
        if (prop === "recordBudgetReserved") {
          return (...args: unknown[]) => {
            if (depth === 0) throw new Error("recordBudgetReserved fora do file lock");
            return (target.recordBudgetReserved as (...a: unknown[]) => unknown)(...args);
          };
        }
        const value = Reflect.get(target, prop) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as Ledger;

    await expect(enforceBudget(base(guarded, { reserveUsd: 0.2 }))).resolves.toBe("continue_same");
  });

  test("sem TTY: não bloqueia esperando input, grava non_interactive e para", async () => {
    const ledger = ledgerWith(2);
    const opts = base(ledger);
    await expect(enforceBudget(opts)).rejects.toBeInstanceOf(BudgetExceededError);
    expect(ledger.readAllEntries().some((e) => e.kind === "budget" && e.event === "non_interactive"
      && e.budget_exceeded_non_interactive === true)).toBe(true);
    expect(opts.audit.readAll().some((e) => e.tipo === "budget.exceeded")).toBe(true);
  });

  test("onExceed stop para sem perguntar e registra a escolha", async () => {
    const ledger = ledgerWith(2);
    const error = await enforceBudget(base(ledger, { budget: budget({ onExceed: "stop" }) })).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BudgetExceededError);
    expect((error as BudgetExceededError).reason).toBe("limit");
    expect(ledger.readAllEntries().some((e) => e.kind === "budget" && e.event === "exceeded" && e.exceeded_choice === "stop")).toBe(true);
  });

  test("decisor registra continue/lower e para no stop", async () => {
    for (const choice of ["continue_same", "lower_effort"] as const) {
      const ledger = ledgerWith(2);
      await expect(enforceBudget(base(ledger, { decide: () => choice }))).resolves.toBe(choice);
      expect(ledger.readAllEntries().some((e) => e.kind === "budget" && e.exceeded_choice === choice)).toBe(true);
    }
    await expect(enforceBudget(base(ledgerWith(2), { decide: () => "stop" }))).rejects.toBeInstanceOf(BudgetExceededError);
  });

  test("hardCeilingUsd para mesmo com continue e registra ceiling_hit", async () => {
    const ledger = ledgerWith(2);
    const opts = base(ledger, { decide: () => "continue_same", budget: budget({ limitUsd: 10, hardCeilingUsd: 1 }) });
    const error = await enforceBudget(opts).catch((e: unknown) => e);
    expect((error as BudgetExceededError).reason).toBe("ceiling");
    expect(ledger.readAllEntries().some((e) => e.kind === "budget" && e.event === "ceiling_hit")).toBe(true);
    expect(opts.audit.readAll().some((e) => e.tipo === "budget.ceiling_hit")).toBe(true);
  });

  test("duas reservas concorrentes não furam o teto (A11)", async () => {
    const ledger = ledgerWith(0.985);
    const opts = base(ledger, {
      budget: budget({ limitUsd: 1, hardCeilingUsd: 1 }),
      reserveUsd: 0.01,
    });
    const results = await Promise.allSettled([enforceBudget(opts), enforceBudget(opts)]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect((rejected as PromiseRejectedResult | undefined)?.reason).toBeInstanceOf(BudgetExceededError);
    expect(((rejected as PromiseRejectedResult).reason as BudgetExceededError).reason).toBe("ceiling");
    const reserved = ledger.readAllEntries().filter(
      (entry) => entry.kind === "budget" && entry.event === "reserved",
    );
    expect(reserved).toHaveLength(1);
    expect(budgetStatus(opts.budget, ledger).spentUsd!).toBeLessThanOrEqual(1);
  });
});

describe("aumento de budget com aprovação (D-30, #372)", () => {
  test("raise aplica os novos valores e o próximo check continua", async () => {
    const ledger = ledgerWith(2);
    const cfg = budget({ limitUsd: 1, hardCeilingUsd: 10 });
    const opts = base(ledger, { budget: cfg, decide: () => ({ choice: "raise" as const, limitUsd: 3 }) });
    await expect(enforceBudget(opts)).resolves.toEqual({ choice: "raise", limitUsd: 3 });
    expect(cfg.limitUsd).toBe(3);
    await expect(enforceBudget({ ...opts, decide: undefined })).resolves.toBe("continue_same");
    const raised = ledger.readAllEntries().find((e) => e.kind === "budget" && e.event === "raised") as
      { old_limit_usd?: number; new_limit_usd?: number } | undefined;
    expect(raised?.old_limit_usd).toBe(1);
    expect(raised?.new_limit_usd).toBe(3);
    expect(raised).not.toHaveProperty("confirmed_ceiling");
    const auditRaised = opts.audit.readAll().find((e) => e.tipo === "budget.raised");
    expect(auditRaised?.payload).not.toHaveProperty("confirmedCeiling");
    expect(opts.audit.readAll().some((e) => e.tipo === "budget.raised")).toBe(true);
  });

  test("raise inválido (<= gasto ou <= limite antigo) fica esgotado", async () => {
    for (const limitUsd of [2, 1] as const) {
      const ledger = ledgerWith(2);
      const cfg = budget({ limitUsd: 1, hardCeilingUsd: 10 });
      const opts = base(ledger, { budget: cfg, decide: () => ({ choice: "raise" as const, limitUsd }) });
      const error = await enforceBudget(opts).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(BudgetExceededError);
      expect((error as BudgetExceededError).reason).toBe("limit");
      expect(cfg.limitUsd).toBe(1);
      expect(ledger.readAllEntries().some((e) => e.kind === "budget" && e.event === "raised")).toBe(false);
      expect(opts.audit.readAll().some((e) => e.tipo === "budget.raise_denied")).toBe(true);
    }
  });

  test("limite acima do teto sem elevar o teto é negado", async () => {
    const ledger = ledgerWith(2);
    const cfg = budget({ limitUsd: 1, hardCeilingUsd: 3 });
    const opts = base(ledger, { budget: cfg, decide: () => ({ choice: "raise" as const, limitUsd: 5 }) });
    await expect(enforceBudget(opts)).rejects.toBeInstanceOf(BudgetExceededError);
    expect(cfg.limitUsd).toBe(1);
    expect(opts.audit.readAll().some((e) => e.tipo === "budget.raise_denied"
      && (e.payload as { reason?: string }).reason === "ceiling_required")).toBe(true);
  });

  test("elevar o teto exige o novo teto e ele é aplicado", async () => {
    const ledger = ledgerWith(2);
    const cfg = budget({ limitUsd: 1, hardCeilingUsd: 3 });
    const opts = base(ledger, { budget: cfg, decide: () => ({ choice: "raise" as const, limitUsd: 5, hardCeilingUsd: 8, confirmedCeiling: true }) });
    await expect(enforceBudget(opts)).resolves.toEqual({ choice: "raise", limitUsd: 5, hardCeilingUsd: 8, confirmedCeiling: true });
    expect(cfg.hardCeilingUsd).toBe(8);
    const raised = ledger.readAllEntries().find((e) => e.kind === "budget" && e.event === "raised") as
      { old_ceiling_usd?: number; new_ceiling_usd?: number; confirmed_ceiling?: boolean } | undefined;
    expect(raised?.old_ceiling_usd).toBe(3);
    expect(raised?.new_ceiling_usd).toBe(8);
    expect(raised?.confirmed_ceiling).toBe(true);
    const audit = opts.audit.readAll().find((e) => e.tipo === "budget.raised");
    expect((audit?.payload as { confirmedCeiling?: boolean } | undefined)?.confirmedCeiling).toBe(true);
  });

  test("novo teto que não sobe é negado", async () => {
    const ledger = ledgerWith(2);
    const cfg = budget({ limitUsd: 1, hardCeilingUsd: 3 });
    const opts = base(ledger, { budget: cfg, decide: () => ({ choice: "raise" as const, limitUsd: 2, hardCeilingUsd: 3 }) });
    await expect(enforceBudget(opts)).rejects.toBeInstanceOf(BudgetExceededError);
    expect(cfg.hardCeilingUsd).toBe(3);
  });

  test("teto novo sem a segunda confirmação é negado", async () => {
    const ledger = ledgerWith(2);
    const cfg = budget({ limitUsd: 1, hardCeilingUsd: 3 });
    const opts = base(ledger, { budget: cfg, decide: () => ({ choice: "raise" as const, limitUsd: 5, hardCeilingUsd: 8 }) });
    const error = await enforceBudget(opts).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BudgetExceededError);
    expect((error as BudgetExceededError).raiseReason).toBe("ceiling_not_confirmed");
    expect((error as Error).message).toContain("not confirmed");
    expect(cfg.hardCeilingUsd).toBe(3);
    expect(opts.audit.readAll().some((e) => e.tipo === "budget.raise_denied"
      && (e.payload as { reason?: string }).reason === "ceiling_not_confirmed")).toBe(true);
  });

  test("effectiveBudget aplica o último raise do run e ignora outros (#389)", () => {
    const ledger = ledgerWith(0);
    ledger.recordBudgetRaised({ run: "r1", agent: "a", old_limit_usd: 1, new_limit_usd: 5 });
    ledger.recordBudgetRaised({ run: "r2", agent: "a", old_limit_usd: 1, new_limit_usd: 9 });
    ledger.recordBudgetRaised({ run: "r1", agent: "a", old_limit_usd: 5, new_limit_usd: 7,
      old_ceiling_usd: 3, new_ceiling_usd: 8 });
    const cfg = budget({ limitUsd: 1, hardCeilingUsd: 3 });
    const eff = effectiveBudget(cfg, ledger, "r1");
    expect(eff.limitUsd).toBe(7);
    expect(eff.hardCeilingUsd).toBe(8);
    expect(cfg.limitUsd).toBe(1); // não muta o config
    expect(effectiveBudget(cfg, ledger, "r3").limitUsd).toBe(1);
  });

  test("effectiveBudget não remove o teto quando o raise só sobe o limite (#389)", () => {
    const ledger = ledgerWith(0);
    ledger.recordBudgetRaised({ run: "r1", agent: "a", old_limit_usd: 1, new_limit_usd: 5 });
    const cfg = budget({ limitUsd: 1, hardCeilingUsd: 3 });
    expect(effectiveBudget(cfg, ledger, "r1").hardCeilingUsd).toBe(3);
  });
});

interface RunOpts { usage?: number; priced?: boolean; final?: boolean; tool?: string; agents?: boolean; maxSteps?: number; finalAfter?: number; context?: number }

/** Run com provider sintético: tool call (ou resposta final) e custo `usage` por chamada. */
async function runWithBudget(budgetCfg: Record<string, unknown>, opts: RunOpts = {}) {
  const { usage = 1000, priced = true, final = false, tool = "ghost", agents = false, maxSteps = 4, finalAfter, context = 8192 } = opts;
  const cwd = mkdtempSync(join(tmpdir(), "astro-budget-enf-run-"));
  let calls = 0;
  const server = Bun.serve({ port: 0, async fetch() {
    calls++;
    const last = final || (finalAfter !== undefined && calls > finalAfter);
    const message = last
      ? { content: "fim", tool_calls: [] }
      : { content: "", tool_calls: [{ id: `c${calls}`, type: "function", function: { name: tool,
        arguments: tool === "handoff"
          ? JSON.stringify({ to: "coder", task: "t", objective: "o", decisions: [], constraints: [], next_steps: [] })
          : "{}" } }] };
    return Response.json({ choices: [{ message }], usage: { prompt_tokens: usage, completion_tokens: 0 } });
  } });
  const configPath = join(cwd, "astro.config.json");
  writeFileSync(configPath, JSON.stringify({
    providers: {
      p: { kind: "openai-compat", baseUrl: `http://127.0.0.1:${server.port}/v1`, credentialRef: "KEY" },
      backup: { kind: "openai-compat", baseUrl: `http://127.0.0.1:${server.port}/v1`, credentialRef: "BACKUP_KEY" },
    },
    models: [{ provider: "p", id: "m", tags: ["writing-code"], context,
      ...(priced ? { price: { inputPerM: 1000, outputPerM: 1000, fonte: "t", verificado: false } } : {}) }],
    agent: { model: "p/m", maxSteps, tools: agents ? ["handoff"] : [] },
    ...(agents ? { agents: {
      planner: { model: "p/m", maxSteps: 2, tools: ["handoff"] },
      coder: { model: "p/m", maxSteps: 2, tools: [] },
    } } : {}),
    budget: budgetCfg,
    paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
  }, null, 2));
  return { cwd, configPath, calls: () => calls, stop: () => server.stop(true) };
}

describe("corte de budget no run (F-05, #132 parte 3)", () => {
  test("não-interativo: para com checkpoint e resume re-aplica o enforcement", async () => {
    const { cwd, configPath, calls, stop } = await runWithBudget({ scope: "day", limitUsd: 9 });
    try {
      await expect(runTask({ configPath, task: "x", cwd, env: { KEY: "k" } })).rejects.toThrow(/budget (esgotado|exhausted)/);
      expect(calls()).toBe(1);
      const ledger = new Ledger(join(cwd, ".astro", "ledger.jsonl"));
      expect(ledger.readStates().find((s) => s.state === "interrupted")?.reason).toBe("budget_exceeded");
      expect(ledger.readAllEntries().some((e) => e.kind === "budget" && e.event === "non_interactive")).toBe(true);
      await expect(runTask({ configPath, task: "x", cwd, env: { KEY: "k" }, resume: ledger.readStates()[0]!.run,
        onBudgetExceeded: () => "continue_same" })).rejects.toThrow(/reached 4 rounds/);
      expect(calls()).toBeGreaterThan(1);
    } finally {
      stop();
    }
  });

  test("parada por budget com handoff recebido não invalida a retomada (I-19)", async () => {
    const { cwd, configPath, stop } = await runWithBudget({ scope: "day", limitUsd: 9 }, { tool: "handoff", agents: true });
    try {
      await expect(runTask({ configPath, task: "x", cwd, env: { KEY: "k" } })).rejects.toThrow(/budget (esgotado|exhausted)/);
      const ledger = new Ledger(join(cwd, ".astro", "ledger.jsonl"));
      expect(ledger.readAllEntries().some((e) => (e as { kind: string }).kind === "handoff.failed")).toBe(false);
      expect(ledger.readStates().some((s) => s.state === "interrupted" && s.reason === "budget_exceeded")).toBe(true);
    } finally {
      stop();
    }
  });

  test("TTY: continue_same segue até o teto; lower_effort reduz os restantes", async () => {
    for (const [choice, expected] of [["continue_same", 4], ["lower_effort", 3]] as const) {
      const { cwd, configPath, calls, stop } = await runWithBudget({ scope: "day", limitUsd: 9 });
      try {
        await expect(runTask({ configPath, task: "x", cwd, env: { KEY: "k" },
          onBudgetExceeded: () => choice })).rejects.toBeDefined();
        expect(calls()).toBe(expected);
      } finally {
        stop();
      }
    }
  });

  test("ceiling cruzado no último step também para e registra o evento", async () => {
    const { cwd, configPath, stop } = await runWithBudget({ scope: "day", limitUsd: 50, hardCeilingUsd: 9 }, { final: true, usage: 10000 });
    try {
      await expect(runTask({ configPath, task: "x", cwd, env: { KEY: "k" }, onBudgetExceeded: () => "continue_same" }))
        .rejects.toThrow(/budget (esgotado|exhausted) \(ceiling\)/);
      expect(new Ledger(join(cwd, ".astro", "ledger.jsonl")).readAllEntries()
        .some((e) => e.kind === "budget" && e.event === "ceiling_hit")).toBe(true);
    } finally {
      stop();
    }
  });

  test("ceiling no último step do multi também para (I-17)", async () => {
    const { cwd, configPath, stop } = await runWithBudget({ scope: "day", limitUsd: 50, hardCeilingUsd: 9 }, { final: true, agents: true, usage: 10000 });
    try {
      await expect(runTask({ configPath, task: "x", cwd, env: { KEY: "k" }, onBudgetExceeded: () => "continue_same" }))
        .rejects.toThrow(/budget (esgotado|exhausted) \(ceiling\)/);
      expect(new Ledger(join(cwd, ".astro", "ledger.jsonl")).readStates()
        .find((s) => s.state === "interrupted")?.reason).toBe("budget_exceeded");
    } finally {
      stop();
    }
  });

  test("preço desconhecido com ceiling para após o uso (B6/I-17)", async () => {
    const { cwd, configPath, calls, stop } = await runWithBudget(
      { scope: "day", limitUsd: 10, hardCeilingUsd: 1 }, { usage: 10, priced: false, final: true });
    try {
      await expect(runTask({ configPath, task: "x", cwd, env: { KEY: "k" }, onBudgetExceeded: () => "continue_same" }))
        .rejects.toThrow(/budget (esgotado|exhausted) \(unknown_price\)/);
      expect(calls()).toBe(1);
      expect(new Auditor(join(cwd, ".astro", "audit.jsonl")).readAll()
        .some((e) => e.tipo === "budget.exceeded" && (e.payload as { reason?: string }).reason === "unknown_price")).toBe(true);
    } finally {
      stop();
    }
  });

  test("TTY: raise aplica o novo limite e o run continua (D-30, #372)", async () => {
    const { cwd, configPath, calls, stop } = await runWithBudget({ scope: "day", limitUsd: 2 });
    let raised = false;
    try {
      await expect(runTask({ configPath, task: "x", cwd, env: { KEY: "k" }, onBudgetExceeded: () => {
        if (raised) return "stop";
        raised = true;
        return { choice: "raise", limitUsd: 15 };
      } })).rejects.toThrow(/reached 4 rounds/);
      expect(calls()).toBe(4);
      const ledger = new Ledger(join(cwd, ".astro", "ledger.jsonl"));
      expect(ledger.readAllEntries().some((e) => e.kind === "budget" && e.event === "raised"
        && e.old_limit_usd === 2 && e.new_limit_usd === 15)).toBe(true);
    } finally {
      stop();
    }
  });

  test("teto elevado vale nos steps seguintes (D-30, #372)", async () => {
    const { cwd, configPath, calls, stop } = await runWithBudget(
      { scope: "day", limitUsd: 2, hardCeilingUsd: 15 }, { usage: 3000, maxSteps: 12 });
    let raised = false;
    try {
      await expect(runTask({ configPath, task: "x", cwd, env: { KEY: "k" }, onBudgetExceeded: () => {
        if (raised) return "stop";
        raised = true;
        return { choice: "raise", limitUsd: 30, hardCeilingUsd: 40, confirmedCeiling: true };
      } })).rejects.toThrow(/budget (esgotado|exhausted) \(limit\)/);
      const entries = new Ledger(join(cwd, ".astro", "ledger.jsonl")).readAllEntries();
      expect(entries.some((e) => e.kind === "budget" && e.event === "ceiling_hit")).toBe(false);
      expect(entries.some((e) => e.kind === "budget" && e.event === "raised" && e.new_ceiling_usd === 40)).toBe(true);
      expect(calls()).toBe(8);
    } finally {
      stop();
    }
  });

  test("relatório usa o limite elevado do run (#389)", async () => {
    const { cwd, configPath, stop } = await runWithBudget({ scope: "day", limitUsd: 2 }, { finalAfter: 1 });
    let raised = false;
    try {
      const report = await runTask({ configPath, task: "x", cwd, env: { KEY: "k" }, onBudgetExceeded: () => {
        if (raised) return "stop";
        raised = true;
        return { choice: "raise", limitUsd: 30 };
      } });
      expect(report.budget?.limitUsd).toBe(30);
    } finally {
      stop();
    }
  });

  test("multi-agent: teto elevado vale depois do handoff (D-30, #393)", async () => {
    // context 100 deixa a reserva da chamada (0,10) abaixo do teto inicial; com o default 8192 a reserva (8,19) já o estouraria.
    const { cwd, configPath, calls, stop } = await runWithBudget(
      { scope: "day", limitUsd: 1, hardCeilingUsd: 3 }, { usage: 2000, context: 100, tool: "handoff", agents: true });
    let raised = false;
    try {
      await expect(runTask({ configPath, task: "x", cwd, env: { KEY: "k" }, onBudgetExceeded: () => {
        if (raised) return "continue_same";
        raised = true;
        return { choice: "raise", limitUsd: 5, hardCeilingUsd: 8, confirmedCeiling: true };
      } })).rejects.toThrow(/reached 2 rounds/);
      const entries = new Ledger(join(cwd, ".astro", "ledger.jsonl")).readAllEntries();
      expect(entries.some((e) => e.kind === "budget" && e.event === "ceiling_hit")).toBe(false);
      const raisedEntry = entries.find((e) => e.kind === "budget" && e.event === "raised") as
        { new_ceiling_usd?: number; confirmed_ceiling?: boolean } | undefined;
      expect(raisedEntry?.new_ceiling_usd).toBe(8);
      expect(raisedEntry?.confirmed_ceiling).toBe(true);
      expect(calls()).toBe(3);
    } finally {
      stop();
    }
  });

  test("mensagem do runTask explica a recusa do aumento (#393)", async () => {
    const { cwd, configPath, stop } = await runWithBudget(
      { scope: "day", limitUsd: 1, hardCeilingUsd: 10 }, { usage: 1000 });
    try {
      await expect(runTask({ configPath, task: "x", cwd, env: { KEY: "k" }, onBudgetExceeded: () => ({
        choice: "raise", limitUsd: 20, hardCeilingUsd: 30 }) }))
        .rejects.toThrow(/physical ceiling not confirmed/);
    } finally {
      stop();
    }
  });

  test("dois processos com US$6 cada não commitam US$12 contra limite de US$10", async () => {
    const dir = mkdtempSync(join(tmpdir(), "astro-budget-proc-"));
    const ledgerPath = join(dir, "ledger.jsonl");
    const auditPath = join(dir, "audit.jsonl");
    const go = join(dir, "go");
    const budgetUrl = pathToFileURL(join(import.meta.dir, "..", "src", "budget.ts")).href;
    const ledgerUrl = pathToFileURL(join(import.meta.dir, "..", "src", "ledger.ts")).href;
    const auditUrl = pathToFileURL(join(import.meta.dir, "..", "src", "audit.ts")).href;
    const script = join(dir, "reserve.ts");
    writeFileSync(script, [
      `import { existsSync } from "node:fs";`,
      `import { BudgetExceededError, enforceBudget } from ${JSON.stringify(budgetUrl)};`,
      `import { Ledger } from ${JSON.stringify(ledgerUrl)};`,
      `import { Auditor } from ${JSON.stringify(auditUrl)};`,
      `const ledger = new Ledger(process.env.LEDGER);`,
      `const audit = new Auditor(process.env.AUDIT);`,
      `while (!existsSync(process.env.GO)) await Bun.sleep(5);`,
      `try {`,
      `  await enforceBudget({ budget: { scope: "day", limitUsd: 10, warnAt: 0.8, onExceed: "stop" },`,
      `    ledger, audit, run: process.env.RUN, agent: "a", reserveUsd: 6 });`,
      `  process.exit(0);`,
      `} catch (error) { process.exit(error instanceof BudgetExceededError ? 2 : 3); }`,
    ].join("\n"));
    const spawn = (run: string) => Bun.spawn(["bun", script], {
      env: { ...process.env, LEDGER: ledgerPath, AUDIT: auditPath, GO: go, RUN: run },
      stdout: "pipe", stderr: "pipe",
    });
    const first = spawn("r1");
    const second = spawn("r2");
    await Bun.sleep(100);
    writeFileSync(go, "go");
    const codes = (await Promise.all([first.exited, second.exited])).sort();
    expect(codes).toEqual([0, 2]);
    const reserved = new Ledger(ledgerPath).readAllEntries()
      .filter((entry) => entry.kind === "budget" && entry.event === "reserved")
      .reduce((sum, entry) => sum + (entry.kind === "budget" ? entry.reserved ?? 0 : 0), 0);
    expect(reserved).toBe(6);
  }, 20_000);
});
