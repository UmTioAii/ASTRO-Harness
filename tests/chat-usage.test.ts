import { describe, expect, test } from "bun:test";
import type { BudgetStatus } from "../src/budget";
import { budgetLine, budgetSegment, quotaSegment, usageLines } from "../src/chat/usage";
import type { SessionSnapshot } from "../src/chat/agent-session";
import { composeEntry } from "../src/providers/catalog";
import type { CodexUsageLimits } from "../src/providers/codex-oauth";
import type { QuotaStatus } from "../src/quota";

const snapshot: SessionSnapshot = {
  id: "s1",
  startedAt: "2026-11-02T10:00:00.000Z",
  model: "p/m1",
  messages: [],
  turns: 3,
  rounds: 7,
  preset: "default",
  tokensIn: 100,
  tokensOut: 50,
  costUsd: 0.001,
};

function status(over: Partial<BudgetStatus> = {}): BudgetStatus {
  return {
    scope: "day",
    limitUsd: 5,
    spentUsd: 1,
    ratio: 0.2,
    warnAt: 0.8,
    warning: false,
    exhausted: false,
    ceilingHit: false,
    remainingUsd: 4,
    reservedUsd: 0,
    estimate: "US$ 1.000000",
    ...over,
  };
}

describe("usageLines / budgetLine / budgetSegment (#63)", () => {
  test("Default shows tokens and cost without turn or round counters", () => {
    expect(usageLines({ ...snapshot, costUsd: null }, undefined)).toEqual([
      "session usage: in 100 / out 50 tokens · cost n/a",
    ]);
    expect(usageLines(snapshot, undefined)).toEqual([
      "session usage: in 100 / out 50 tokens · cost US$ 0.001000",
    ]);
  });

  test("Control adds turn and round counters", () => {
    expect(usageLines({ ...snapshot, preset: "control" }, undefined)).toEqual([
      "session usage: 3 turn(s) · 7 round(s) · in 100 / out 50 tokens · cost US$ 0.001000",
    ]);
  });

  test("with budget day shows spend/limit/pct/remaining/warning", () => {
    expect(usageLines(snapshot, status())).toEqual([
      "session usage: in 100 / out 50 tokens · cost US$ 0.001000",
      "budget day: spend US$ 1.000000 / limit US$ 5.000000 (20%) · remaining US$ 4.000000 · warning at 80%",
    ]);
  });

  test("budgetLine flags warning, exhausted and ceiling; use-as-you-go has no limit", () => {
    expect(budgetLine(status({ warning: true, ratio: 0.9 }))).toContain("⚠ warning");
    expect(budgetLine(status({ exhausted: true, ratio: 1, warning: true }))).toContain("EXHAUSTED");
    expect(budgetLine(status({ ceilingHit: true, spentUsd: 6, ratio: 1.2, remainingUsd: 0 }))).toContain("CEILING REACHED");
    // combined flag order
    expect(budgetLine(status({ warning: true, exhausted: true, ceilingHit: true, ratio: 1 })))
      .toContain("⚠ warning · EXHAUSTED · CEILING REACHED");
    expect(budgetLine(status({ scope: "use-as-you-go", limitUsd: null, ratio: null, remainingUsd: null })))
      .toBe("budget use-as-you-go: spend US$ 1.000000 (no limit)");
    // unknown price never becomes zero
    expect(budgetLine(status({ spentUsd: null, ratio: null, remainingUsd: null }))).toContain("spend n/a");
  });

  test("budgetSegment is short for the status bar and uses n/a when the price is missing", () => {
    expect(budgetSegment(status())).toBe("budget: 20% · US$ 1.000000/US$ 5.000000");
    expect(budgetSegment(status({ scope: "use-as-you-go", limitUsd: null, ratio: null, remainingUsd: null })))
      .toBe("budget: spend US$ 1.000000");
    expect(budgetSegment(status({ limitUsd: null, ratio: null, spentUsd: null, remainingUsd: null })))
      .toBe("budget: spend n/a");
  });
});

function quota(over: Partial<QuotaStatus> = {}): QuotaStatus {
  return { quotaDomain: "d", warnAt: 0.8, warning: true, exhausted: false, ...over };
}

describe("quotaSegment (#64)", () => {
  test("shows daily tokens, monthly cost, or both", () => {
    expect(quotaSegment(quota({ dailyTokens: { used: 90, limit: 100, ratio: 0.9, known: true } })))
      .toBe("quota d: 90% of daily tokens (90/100)");
    expect(quotaSegment(quota({ monthlyCostUsd: { used: 4.5, limit: 5, ratio: 0.9, known: true } })))
      .toBe("quota d: 90% of monthly cost (US$ 4.50/US$ 5.00)");
    expect(quotaSegment(quota({
      dailyTokens: { used: 90, limit: 100, ratio: 0.9, known: true },
      monthlyCostUsd: { used: 4.5, limit: 5, ratio: 0.9, known: true },
    }))).toBe("quota d: 90% of daily tokens (90/100) · 90% of monthly cost (US$ 4.50/US$ 5.00)");
  });
});

describe("model override in /usage (#625)", () => {
  const demo = composeEntry({
    key: "demo", name: "Demo", kind: "openai-compat",
    models: [
      { ref: "gpt-5.5", price: null, free: false, overrides: { context: 64000 } },
      { ref: "meta/llama-3.3-70b-instruct", price: null, free: false },
    ],
  });

  test("shows the effective and catalog value for the active model", () => {
    expect(usageLines({ ...snapshot, model: "demo/gpt-5.5" }, undefined, [demo])).toEqual([
      "session usage: in 100 / out 50 tokens · cost US$ 0.001000",
      "model demo/gpt-5.5: context 64000 (catalog 272000) · maxOutput 64000 (catalog 128000)",
    ]);
  });

  test("stays unchanged when the active model has no override", () => {
    expect(usageLines({ ...snapshot, model: "demo/meta/llama-3.3-70b-instruct" }, undefined, [demo]))
      .toEqual(["session usage: in 100 / out 50 tokens · cost US$ 0.001000"]);
    expect(usageLines({ ...snapshot, model: "unknown/model" }, undefined, [demo]))
      .toEqual(["session usage: in 100 / out 50 tokens · cost US$ 0.001000"]);
  });
});

describe("codex usage line in /usage (#1001)", () => {
  const limits: CodexUsageLimits = {
    fiveHour: { usedPercent: 42, resetsAt: "2026-12-14T18:00:00.000Z" },
    weekly: { usedPercent: 5, resetsAt: "2026-12-21T00:00:00.000Z" },
  };

  test("codex-oauth replaces the token line with the limit windows; the budget line is unchanged", () => {
    expect(usageLines(snapshot, status(), undefined, { provider: "codex-oauth", usage: limits })).toEqual([
      "codex usage: 5h: 42% used (resets 2026-12-14T18:00:00.000Z) · weekly: 5% used (resets 2026-12-21T00:00:00.000Z)",
      "budget day: spend US$ 1.000000 / limit US$ 5.000000 (20%) · remaining US$ 4.000000 · warning at 80%",
    ]);
  });

  test("a failed usage fetch renders n/a and the command still succeeds", () => {
    expect(usageLines(snapshot, undefined, undefined, { provider: "codex-oauth", usage: undefined }))
      .toEqual(["codex usage: n/a (unavailable)"]);
  });

  test("non-codex providers render exactly as today", () => {
    expect(usageLines(snapshot, status())).toEqual([
      "session usage: in 100 / out 50 tokens · cost US$ 0.001000",
      "budget day: spend US$ 1.000000 / limit US$ 5.000000 (20%) · remaining US$ 4.000000 · warning at 80%",
    ]);
  });
});
