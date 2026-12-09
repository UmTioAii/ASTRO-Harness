import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentSession } from "../src/chat/agent-session";
import { testEnv } from "./setup";

/** Provider stub: the reply delay keeps a turn in flight while `close()` is called. */
function setup(opts: { delayMs?: number; ignoreAbort?: boolean } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "astro-chat-close-"));
  const server = Bun.serve({ port: 0, async fetch() {
    await new Promise((resolve) => setTimeout(resolve, opts.delayMs ?? 200));
    return Response.json({ choices: [{ message: { content: "ok" } }],
      usage: { prompt_tokens: 10, completion_tokens: 5 } });
  } });
  const configPath = join(cwd, "astro.config.json");
  writeFileSync(configPath, JSON.stringify({
    providers: { p: { kind: "openai-compat", baseUrl: `http://127.0.0.1:${server.port}/v1`, credentialRef: "KEY" } },
    models: [{ provider: "p", id: "m1", tags: ["writing-code"], context: 8192,
      price: { inputPerM: 1, outputPerM: 1, fonte: "t", verificado: false } }],
    agent: { model: "p/m1", maxSteps: 3, tools: [] },
    paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
  }));
  const auditPath = join(cwd, ".astro", "audit.jsonl");
  const completed = (): number => {
    try {
      return readFileSync(auditPath, "utf-8").split("\n")
        .filter((line) => line.includes("run.completed")).length;
    } catch {
      return 0;
    }
  };
  return {
    cwd, completed,
    session: () => new AgentSession({ configPath, cwd, env: testEnv({ KEY: "k" }), systemPrompt: "sys" }),
    stop: () => server.stop(true),
  };
}

const startTurn = (chat: AgentSession): Promise<unknown> =>
  chat.send("hello").catch(() => undefined);

describe("close() during a turn (#859)", () => {
  // RED before the fix: close() threw "turn already in progress" while the turn
  // was in flight, the TUI swallowed it and `run.completed` was never audited.
  test("audits run.completed exactly once when closed during a turn", async () => {
    const { completed, session, stop } = setup();
    const chat = session();
    const turn = startTurn(chat);
    await Bun.sleep(25);
    await chat.close();
    await turn;
    expect(completed()).toBe(1);
    stop();
  });

  test("an aborted turn still produces the terminal audit", async () => {
    const { completed, session, stop } = setup({ delayMs: 400 });
    const chat = session();
    const controller = new AbortController();
    const turn = chat.send("hello", controller.signal).catch(() => undefined);
    await Bun.sleep(25);
    controller.abort();
    await chat.close();
    await turn;
    expect(completed()).toBe(1);
    stop();
  });

  test("the drain is bounded when the provider ignores the signal", async () => {
    const { completed, session, stop } = setup({ delayMs: 800 });
    const chat = session();
    const turn = startTurn(chat);
    await Bun.sleep(25);
    const started = Date.now();
    await chat.close({ drainMs: 100 });
    expect(Date.now() - started).toBeLessThan(600);
    expect(completed()).toBe(1);
    await turn;
    await chat.close();
    expect(completed()).toBe(1); // memoized: still one terminal event
    stop();
  });

  test("concurrent close calls share one terminal audit", async () => {
    const { completed, session, stop } = setup();
    const chat = session();
    const turn = startTurn(chat);
    await Bun.sleep(25);
    const first = chat.close();
    const second = chat.close();
    expect(second).toBe(first);
    await Promise.all([first, second]);
    await turn;
    expect(completed()).toBe(1);
    stop();
  });

  test("a close without a turn stays synchronous on the audit", async () => {
    const { completed, session, stop } = setup();
    const chat = session();
    await chat.close();
    expect(completed()).toBe(1);
    stop();
  });
});
