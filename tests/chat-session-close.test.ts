import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentSession } from "../src/chat/agent-session";
import { testEnv } from "./setup";

interface Env {
  completed: () => Array<{ tipo: string; payload: Record<string, unknown> }>;
  outcomes: () => Array<{ tipo: string; payload: Record<string, unknown> }>;
  eventsFor: (tipo: string) => Array<{ tipo: string; payload: Record<string, unknown> }>;
  session: () => AgentSession;
}

/** Provider stub: the reply delay keeps a turn in flight while `close()` is called. */
function setup(opts: { delayMs?: number; status?: number; maxTurns?: number } = {}): Env & { stop(): void } {
  const cwd = mkdtempSync(join(tmpdir(), "astro-chat-close-"));
  const server = Bun.serve({ port: 0, async fetch() {
    await new Promise((resolve) => setTimeout(resolve, opts.delayMs ?? 200));
    if (opts.status !== undefined && opts.status >= 400) return new Response("boom", { status: opts.status });
    return Response.json({ choices: [{ message: { content: "ok" } }],
      usage: { prompt_tokens: 10, completion_tokens: 5 } });
  } });
  const configPath = join(cwd, "astro.config.json");
  writeFileSync(configPath, JSON.stringify({
    version: "2.0.0",
    providers: { p: { kind: "openai-compat", baseUrl: `http://127.0.0.1:${server.port}/v1`, credentialRef: "KEY" } },
    models: [{ provider: "p", id: "m1", tags: ["writing-code"], context: 8192,
      price: { inputPerM: 1, outputPerM: 1, fonte: "t", verificado: false } }],
    agent: { model: "p/m1", maxSteps: 3, tools: [] },
    ...(opts.maxTurns === undefined ? {} : { run: { maxTurns: opts.maxTurns, maxRoundsPerTurn: 10 } }),
    paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
  }));
  const auditPath = join(cwd, ".astro", "audit.jsonl");
  const events = (): Array<{ tipo: string; payload: Record<string, unknown> }> => {
    try {
      return readFileSync(auditPath, "utf-8").split("\n").filter((line) => line !== "")
        .map((line) => JSON.parse(line) as { tipo: string; payload: Record<string, unknown> });
    } catch {
      return [];
    }
  };
  const completed = (): Array<{ tipo: string; payload: Record<string, unknown> }> =>
    events().filter((event) => event.tipo === "run.completed");
  const outcomes = (): Array<{ tipo: string; payload: Record<string, unknown> }> =>
    events().filter((event) => event.tipo === "run.completed" || event.tipo === "run.cancelled" || event.tipo === "run.stopped");
  return {
    completed, outcomes,
    eventsFor: (tipo: string) => events().filter((event) => event.tipo === tipo),
    session: () => new AgentSession({ configPath, cwd, env: testEnv({ KEY: "k" }), systemPrompt: "sys" }),
    stop: () => server.stop(true),
  };
}

/** Runs one case and always stops the stub server, so a failing assertion cannot leak it. */
async function withEnv(
  opts: { delayMs?: number; status?: number; maxTurns?: number },
  run: (env: Env) => Promise<void>,
): Promise<void> {
  const env = setup(opts);
  try {
    await run(env);
  } finally {
    env.stop();
  }
}

const startTurn = (chat: AgentSession): Promise<unknown> => chat.send("hello").catch(() => undefined);

describe("close() during a turn (#859)", () => {
  // RED before the fix: close() threw "turn already in progress" while the turn
  // was in flight, the TUI swallowed it and `run.completed` was never audited.
  test("audits run.completed exactly once when closed during a turn", async () => {
    await withEnv({}, async ({ completed, outcomes, session }) => {
      const chat = session();
      const turn = startTurn(chat);
      await Bun.sleep(25);
      await chat.close();
      await turn;
      // AC1: one run-outcome event in total, not one run.completed plus a
      // run.stopped from the aborted turn.
      expect(outcomes()).toHaveLength(1);
      expect(outcomes()[0]?.tipo).toBe("run.completed");
      expect(completed()).toHaveLength(1);
      // A cancelled turn is not a failure: no turn.failed, outcome stays ok.
      expect(outcomes()[0]?.payload).toMatchObject({ outcome: "ok" });
      // The turn was aborted before the provider answered: it contributes no
      // usage, and the audit is still the single terminal event for the run.
      expect(completed()[0]?.payload).toMatchObject({ session: true, turns: 0, tokensIn: 0 });
    });
  });

  test("a completed turn's usage reaches the terminal audit", async () => {
    await withEnv({ delayMs: 0 }, async ({ completed, outcomes, session }) => {
      const chat = session();
      await chat.send("hello");
      await chat.close();
      expect(completed()).toHaveLength(1);
      expect(outcomes()).toHaveLength(1);
      expect(completed()[0]?.payload.turns).toBe(1);
      expect(completed()[0]?.payload.tokensIn).toBeGreaterThan(0);
      expect(completed()[0]?.payload.tokensOut).toBeGreaterThan(0);
    });
  });

  test("aborts the turn itself, without relying on the caller's signal", async () => {
    // No signal is passed: an automatic wake turn looks exactly like this, and the
    // session must still settle the turn instead of draining until the bound.
    await withEnv({ delayMs: 30_000 }, async ({ completed, session }) => {
      const chat = session();
      const turn = startTurn(chat);
      await Bun.sleep(25);
      const started = Date.now();
      await chat.close();
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(completed()).toHaveLength(1);
      await turn;
    });
  });

  test("a turn that outlives the bound ends the run as cancelled", async () => {
    await withEnv({ delayMs: 800 }, async ({ completed, outcomes, session }) => {
      const chat = session();
      const turn = startTurn(chat);
      await Bun.sleep(25);
      // The bound wins while the turn is still running: the run did not complete,
      // so `run.completed` with partial counters would report a finished run that
      // spent nothing; the terminal event is the cancellation (issue option B).
      const started = Date.now();
      await chat.close({ drainMs: 0 });
      expect(Date.now() - started).toBeLessThan(600);
      expect(completed()).toHaveLength(0);
      expect(outcomes()).toHaveLength(1);
      expect(outcomes()[0]).toMatchObject({ tipo: "run.cancelled", payload: { reason: "close_timeout" } });
      await turn;
      expect(completed()).toHaveLength(0);
      expect(outcomes()).toHaveLength(1); // memoized: exactly one terminal event
      await chat.close();
      expect(outcomes()).toHaveLength(1);
    });
  });

  test("an invalid drain bound falls back to the default instead of hanging", async () => {
    await withEnv({ delayMs: 100 }, async ({ completed, session }) => {
      const chat = session();
      const turn = startTurn(chat);
      await Bun.sleep(25);
      await chat.close({ drainMs: Number.NaN });
      expect(completed()).toHaveLength(1);
      await turn;
    });
  });

  test("a turn that throws records the failure and still yields one terminal audit", async () => {
    await withEnv({ delayMs: 0, status: 500 }, async ({ completed, outcomes, eventsFor, session }) => {
      const chat = session();
      // The provider fails before close(): a real failure, not a cancellation.
      await chat.send("hello").catch(() => undefined);
      await chat.close();
      expect(outcomes()).toHaveLength(1);
      // Suppressing run.stopped must not hide the failure: the turn records itself
      // and the run outcome carries it.
      expect(eventsFor("turn.failed")).toHaveLength(1);
      expect(eventsFor("turn.failed")[0]?.payload).toMatchObject({ error: "ProviderError" });
      expect(completed()).toHaveLength(1);
      expect(completed()[0]?.payload).toMatchObject({ outcome: "error", failedTurns: 1 });
    });
  });

  test("a turn refused by the session turn cap is audited", async () => {
    await withEnv({ delayMs: 0, maxTurns: 1 }, async ({ completed, eventsFor, session }) => {
      const chat = session();
      await chat.send("hello"); // the first turn fills run.maxTurns
      await expect(chat.send("again")).rejects.toThrow("maxTurns");
      await chat.close();
      expect(eventsFor("turn.failed")).toHaveLength(1);
      expect(eventsFor("turn.failed")[0]?.payload).toMatchObject({ error: "MaxTurnsError" });
      expect(completed()[0]?.payload).toMatchObject({ outcome: "error", failedTurns: 1, turns: 1 });
    });
  });

  test("concurrent close calls share one terminal audit", async () => {
    await withEnv({}, async ({ completed, session }) => {
      const chat = session();
      const turn = startTurn(chat);
      await Bun.sleep(25);
      const first = chat.close();
      const second = chat.close();
      expect(second).toBe(first);
      await Promise.all([first, second]);
      await turn;
      expect(completed()).toHaveLength(1);
    });
  });

  test("send after close starts rejects as closed, not as busy", async () => {
    await withEnv({}, async ({ completed, session }) => {
      const chat = session();
      const turn = startTurn(chat);
      await Bun.sleep(25);
      const closing = chat.close();
      await expect(chat.send("again")).rejects.toThrow("chat session closed");
      await closing;
      await turn;
      expect(completed()).toHaveLength(1);
    });
  });

  test("a close without a turn stays synchronous on the audit", async () => {
    await withEnv({}, async ({ completed, session }) => {
      const chat = session();
      await chat.close();
      expect(completed()).toHaveLength(1);
    });
  });
});
