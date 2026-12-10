import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auditor } from "../src/audit";
import { Ledger } from "../src/ledger";
import type { CompletionRequest, CompletionResponse, Provider } from "../src/providers/types";
import type { ModelEntry } from "../src/core/registry";
import { runSession, type SessionOptions } from "../src/core/session";
import { ToolExecutor } from "../src/tools/executor";

const model: ModelEntry = {
  provider: "openai", id: "m", tags: [], context: 128000, status: "active",
  price: { inputPerM: 1, outputPerM: 1, fonte: "t", verificado: false },
};
const resp = (p: Partial<CompletionResponse>): CompletionResponse => ({
  content: "", toolCalls: [], usage: { inputTokens: 10, outputTokens: 5 }, ...p,
});

/** Single provider: `purpose: "cheap"` calls are the judge; the rest is the run script. */
function setup(
  script: CompletionResponse[],
  judge?: (req: CompletionRequest) => Promise<CompletionResponse>,
) {
  const cwd = mkdtempSync(join(tmpdir(), "astro-empty-completion-"));
  const requests: CompletionRequest[] = [];
  const judgeRequests: CompletionRequest[] = [];
  let i = 0;
  const provider: Provider = {
    complete: async (req) => {
      if (req.purpose === "cheap") {
        judgeRequests.push(req);
        if (judge === undefined) throw new Error("judge called without a script");
        return judge(req);
      }
      requests.push(req);
      return script[i++]!;
    },
  };
  const audit = new Auditor(join(cwd, "audit.jsonl"));
  const ledger = new Ledger(join(cwd, "ledger.jsonl"));
  const opts: SessionOptions = {
    run: "r1", agent: "default", credentialRef: "OPENAI_API_KEY", quotaDomain: "default",
    cwd, provider, model,
    executor: new ToolExecutor({ approveTool: () => true, tools: [], allow: [], audit }),
    ledger, audit, maxSteps: 5,
  };
  return { cwd, opts, audit, ledger, requests, judgeRequests };
}

const auditOf = (s: ReturnType<typeof setup>, tipo: string) =>
  s.audit.readAll().filter((e) => e.tipo === tipo);

describe("an empty completion is not a successful run (#909)", () => {
  test("empty once, then text: the text is shown and exactly one retry was audited", async () => {
    const s = setup([resp({ content: "" }), resp({ content: "done text" })]);
    const r = await runSession(s.opts, "say something");
    expect(r.final).toBe("done text");
    expect(s.requests).toHaveLength(2);
    // The retry is the same request: no message injected into history.
    expect(s.requests[1]!.messages).toEqual(s.requests[0]!.messages);
    expect(auditOf(s, "turn.empty_retry")).toHaveLength(1);
    // The retried text completes the run normally.
    expect(s.ledger.lastState("r1")?.state).toBe("completed");
  });

  test("empty twice: run stops with empty_completion, judge skipped, never completed, visible line", async () => {
    const s = setup(
      [resp({ content: "" }), resp({ content: "   " })],
      async () => resp({ content: JSON.stringify({ verdict: "done", reason: "must not be called" }) }),
    );
    s.opts.judge = "on";
    const err = await runSession(s.opts, "say something").then(() => undefined, (e: unknown) => e);
    // Stopped: a typed stop, not a silent empty success.
    expect(err).toBeInstanceOf(Error);
    // The TUI renders the stop as a line: it must be visible (non-empty).
    expect((err as Error).message.trim().length).toBeGreaterThan(0);
    // One retry of the same request, then stop.
    expect(s.requests).toHaveLength(2);
    expect(s.requests[1]!.messages).toEqual(s.requests[0]!.messages);
    expect(auditOf(s, "turn.empty_retry")).toHaveLength(1);
    // run.stopped and judge.skipped both carry the empty_completion reason.
    expect(auditOf(s, "run.stopped").map((e) => e.payload)).toContainEqual({ reason: "empty_completion" });
    expect(auditOf(s, "judge.skipped").map((e) => e.payload.reason)).toContain("empty_completion");
    // The emptiness check runs before the judge: the judge never saw the empty completion.
    expect(s.judgeRequests).toHaveLength(0);
    // Never completed: no completed run_state, no run.completed audit.
    expect(s.ledger.readStates().some((e) => e.state === "completed")).toBe(false);
    expect(auditOf(s, "run.completed")).toHaveLength(0);
  });
});
