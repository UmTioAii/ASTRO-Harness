/**
 * Task 10 of #680 (#805, spec §7): process-composition E2E through the real
 * `bun run dev` entrypoint (`bun src/cli.ts`, the `dev` script) with a fake TTY
 * preload, a gating mock provider and no real credentials.
 *
 * RED: before composition the `subagent` tool is unregistered, so the executor
 * denies both create calls, no child provider request ever overlaps and the
 * in-flight assertion below fails (two returned IDs alone do not pass).
 *
 * All temp state lives under the approved %TEMP%\\astro directory.
 */
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Auditor } from "../src/audit";
import { Ledger } from "../src/ledger";
import { runTask } from "../src/core/app";
import { saveHomeState } from "../src/home-state";
import { TERMS_VERSION } from "../src/terms";
import { SHELL_CONSENT_VERSION } from "../src/shell-consent";
import { canonicalFolder } from "../src/trust";
import { stepEnv } from "../scripts/release-check";
import { testEnv } from "./setup";
import { redactSecrets, stripInvisible } from "../src/sanitize-external";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/** Fake-TTY preload shared with the packed smoke (#542): pipes pass as a terminal. */
const preload = join(root, "scripts", "packed-smoke-tty.ts");
const tempBase = join(tmpdir(), "astro");
mkdirSync(tempBase, { recursive: true });
const dir = (): string => mkdtempSync(join(tempBase, "astro-subagent-e2e-"));

/** CI runners are slow; on Windows the fake-TTY child has exceeded 90s (~91s observed, #951). */
const waitBudget = process.platform === "win32" ? 180_000 : 90_000;

const stripAnsi = (text: string): string =>
  text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").replace(/\u001b\][^\u0007]*\u0007/g, "");

/**
 * #983: a failing wait must carry evidence. On the windows-latest runner the
 * fake-TTY child sometimes fails by timeout with nothing in the test output, so the
 * failure is unactionable. The dump keeps the head and the tail of the child output:
 * the root cause is usually printed once at the start, while the tail is full of TUI
 * frames. ANSI codes are stripped and the text is redacted before it reaches the CI
 * log (I-03).
 */
function childDump(out: string, err: string, exit: number | null): string {
  const excerpt = (text: string): string => {
    const clean = redactSecrets(stripInvisible(stripAnsi(text).replace(/\r/g, "\n")));
    if (clean.length <= 1500) return clean;
    const omitted = clean.length - 1500;
    return `${clean.slice(0, 400)}\n[... ${omitted} chars omitted ...]\n${clean.slice(-1100)}`;
  };
  return [
    `child exit code: ${exit === null ? "alive" : exit}`,
    "--- child stdout (head/tail) ---",
    excerpt(out),
    "--- child stderr (head/tail) ---",
    excerpt(err),
  ].join("\n");
}

function timeoutEvidence(
  label: string,
  out: string,
  err: string,
  exit: number | null,
  ms: number,
): Error {
  return new Error(`${label} timed out after ${ms}ms\n${childDump(out, err, exit)}`);
}

interface Gate { inFlight: number; maxInFlight: number; waiters: Array<() => void> }

test("bun run dev (fake TTY): two subagent provider requests overlap before either release, bounded wake, clean shutdown", async () => {
  const cwd = dir();
  const home = dir();
  const gate: Gate = { inFlight: 0, maxInFlight: 0, waiters: [] };
  const releaseAll = (): void => { for (const w of gate.waiters.splice(0)) w(); };
  const hold = (): Promise<void> => new Promise((resolveHold) => { gate.waiters.push(resolveHold); });
  const sentTools: string[][] = [];
  const wakePrompts: string[] = [];
  let wakeCount = 0;
  /** #859: the turn held open so Ctrl+C lands while the session is busy. */
  let slowStarted = false;
  const usage = { prompt_tokens: 10, completion_tokens: 5 };
  const final = (content: string): Response => Response.json({ choices: [{ message: { content } }], usage });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
    const url = new URL(req.url);
    if (req.method === "GET" || url.pathname.endsWith("/models")) return Response.json({ data: [{ id: "m1" }] });
    const body = (await req.json()) as {
      messages?: Array<{ role: string; content: unknown }>;
      tools?: Array<{ function?: { name: string } }>;
    };
    sentTools.push((body.tools ?? []).map((t) => t.function?.name ?? "?"));
    const last = body.messages?.at(-1);
    const content = typeof last?.content === "string" ? last.content : "";
    // Automatic wake: a synthetic parent turn carrying <background-result> envelopes.
    if (last?.role === "user" && content.includes("<background-result>")) {
      wakeCount += 1;
      wakePrompts.push(content);
      return final("WAKE-OK");
    }
    // Child generation: gated until the test releases it (tracks real overlap).
    if (last?.role === "user" && content.includes("CHILD-GATE")) {
      gate.inFlight += 1;
      gate.maxInFlight = Math.max(gate.maxInFlight, gate.inFlight);
      try { await hold(); } finally { gate.inFlight -= 1; }
      return final("child-done");
    }
    // #859: a turn the test holds open, so Ctrl+C is pressed while #busy is true.
    if (last?.role === "user" && content.includes("SLOW-HOLD")) {
      slowStarted = true;
      await hold();
      return final("SLOW-OK");
    }
    // Parent turn after tool results.
    if (last?.role === "tool") return final("PARENT-FINAL");
    // Initial prompt: two background `subagent` creates.
    const creates = ["CHILD-GATE-alpha", "CHILD-GATE-beta"].map((prompt, index) => ({
      id: `c${index + 1}`,
      type: "function" as const,
      function: { name: "subagent", arguments: JSON.stringify({ agent: "general", description: `delegate ${index + 1}`, prompt, background: true }) },
    }));
    return Response.json({ choices: [{ message: { content: "", tool_calls: creates } }], usage });
  } });

  writeFileSync(join(cwd, "astro.config.json"), JSON.stringify({
    providers: { p: { kind: "openai-compat", baseUrl: `http://127.0.0.1:${server.port}/v1`, credentialRef: "KEY" } },
    models: [{ provider: "p", id: "m1", tags: ["writing-code"], context: 8192,
      price: { inputPerM: 1, outputPerM: 1, fonte: "t", verificado: false } }],
    // `agent.tools` omitted: the default allowlist is exercised; no `spawn` section.
    agent: { model: "p/m1", maxSteps: 6 },
    agents: { maxActive: 3 },
    permissions: { mode: "bypass" },
    paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
  }));
  saveHomeState({
    version: 1,
    trust: { folders: [canonicalFolder(cwd)] },
    migrations: { providers: true, trust: true },
    terms: { version: TERMS_VERSION, acceptedAt: new Date().toISOString() },
    shell: { version: SHELL_CONSENT_VERSION, acceptedAt: new Date().toISOString() },
  }, join(home, "state.json"));

  // Real `bun run dev` entrypoint: the temp project's `dev` script embeds the
  // fake-TTY preload (`bun run` drops outer `--preload` args) and points at the
  // repo's src/cli.ts with forward-slash absolute paths. Config comes from
  // ./astro.config.json in the project cwd, as in the packed smoke (#542).
  writeFileSync(join(cwd, "package.json"), JSON.stringify({
    name: "astro-subagent-e2e", private: true,
    scripts: { dev: `bun --preload=${preload.replaceAll("\\", "/")} ${join(root, "src", "cli.ts").replaceAll("\\", "/")}` },
  }, null, 2));
  const proc = Bun.spawn(["bun", "run", "dev", "--no-global-config"], {
    cwd, // project = cwd; config from ./astro.config.json
    stdin: "pipe", stdout: "pipe", stderr: "pipe",
    // Base-env allowlist like the packed smoke (stepEnv): the child must not see
    // CI/GITHUB_ACTIONS — Ink's is-in-ci then forces non-interactive mode, which
    // writes only the <Static> welcome and never the dynamic frame with the
    // model, so the boot wait below would hang on CI runners (#805).
    env: {
      ...stepEnv(process.env),
      KEY: "k", ASTRO_HOME: home, ASTRO_ALLOW_PRIVATE_URLS: "1", NO_COLOR: "1",
    },
  });
  let out = "";
  let err = "";
  void (async () => { for await (const chunk of proc.stdout) out += new TextDecoder().decode(chunk); })();
  void (async () => { for await (const chunk of proc.stderr) err += new TextDecoder().decode(chunk); })();
  const plain = (): string => stripAnsi(out);
  const waitFor = async (check: () => boolean, ms: number, label: string): Promise<void> => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (check()) return;
      await Bun.sleep(50);
    }
    if (!check()) throw timeoutEvidence(label, out, err, proc.exitCode, ms);
  };

  try {
    // TUI boots on the fake TTY and shows the model; fail fast with the child's
    // own output if it dies before rendering (CI runners are slow, hence 120s).
    await waitFor(() => plain().includes("p/m1") || proc.exitCode !== null, 120_000, "boot");
    expect(proc.exitCode === null,
      `TUI boot failed; exit=${proc.exitCode}\nSTDOUT tail:\n${out.slice(-2000)}\nSTDERR tail:\n${err.slice(-2000)}`).toBe(true);
    // Type the initial prompt (text and Enter as separate chunks, like a real TTY).
    await proc.stdin.write("delegue duas vezes");
    await proc.stdin.flush();
    await Bun.sleep(150);
    await proc.stdin.write("\r");
    await proc.stdin.flush();
    // Two child provider requests genuinely in flight before either is released.
    await waitFor(() => gate.maxInFlight === 2, waitBudget, "two subagent requests overlap");
    expect(gate.maxInFlight).toBe(2);
    // The registered tool reached the provider (RED: unregistered -> denied, overlap stays 0).
    expect(sentTools[0] ?? []).toContain("subagent");
    // Release the children: both settle and coalesce into a bounded wake turn.
    releaseAll();
    await waitFor(() => wakeCount >= 1, waitBudget, "wake turn");
    expect(wakeCount).toBeLessThanOrEqual(2);
    for (const wake of wakePrompts) expect(Buffer.byteLength(wake, "utf8")).toBeLessThanOrEqual(32_768 + 1_024);
    // TUI rendering: parent final answer and the automatic wake turn are on screen.
    await waitFor(() => plain().includes("PARENT-FINAL"), waitBudget, "parent final");
    await waitFor(() => plain().includes("WAKE-OK"), waitBudget, "wake result");
    // #859: Ctrl+C must land while a turn is in flight, not after an idle wait.
    // The next turn is held by the provider, so `slowStarted` proves the session
    // was busy when the signal was written; the old quiescent-idle dance hid the
    // exact flake this test exists for.
    await proc.stdin.write("turno lento SLOW-HOLD");
    await proc.stdin.flush();
    await Bun.sleep(150);
    await proc.stdin.write("\r");
    await proc.stdin.flush();
    await waitFor(() => slowStarted, waitBudget, "slow turn start");
    // Clean shutdown during the turn: ctrl+c exits 0 (ordered close, no hang).
    await proc.stdin.write("\u0003");
    await proc.stdin.flush();
    await waitFor(() => proc.exitCode !== null, waitBudget, "ordered shutdown");
    expect(proc.exitCode, `unexpected exit\n${childDump(out, err, proc.exitCode)}`).toBe(0);
  } finally {
    releaseAll();
    if (proc.exitCode === null) proc.kill();
    server.stop(true);
  }

  // Audit/ledger stay hash-only; the epoch close is clean (no close_timeout).
  // The close event is fsynced before the process exits, but poll as a safety
  // net: a late write must not be missed and a swallowed close must still fail
  // here with the named assertion. A torn trailing line reads as "not yet".
  const auditPath = join(cwd, ".astro", "audit.jsonl");
  const readAudit = (): ReturnType<Auditor["readAll"]> => {
    try { return existsSync(auditPath) ? new Auditor(auditPath).readAll() : []; } catch { return []; }
  };
  await waitFor(() => readAudit().some((e) => e.tipo === "run.completed"), 30_000, "audit run.completed");
  const audit = readAudit();
  expect(audit.filter((e) => e.tipo === "run.completed")).toHaveLength(1);
  expect(audit.some((e) => e.tipo === "subagent.admitted")).toBe(true);
  expect(audit.some((e) => e.tipo === "subagent.close" && (e.payload as { code?: string }).code === "close_timeout")).toBe(false);
  expect(JSON.stringify(audit)).not.toContain("CHILD-GATE");
  const ledgerPath = join(cwd, ".astro", "ledger.jsonl");
  if (existsSync(ledgerPath)) expect(readFileSync(ledgerPath, "utf8")).not.toContain("CHILD-GATE");
  void new Ledger(ledgerPath).readAll();
}, 900_000);

test("bun run dev (fake TTY): ctrl+c during an automatic wake turn still audits run.completed once (#859)", async () => {
  // RED before #859: a wake turn never sets the TUI's busyRef, so ctrl+c took the
  // idle path and unmounted while the session was busy; close() rejected with
  // "turn already in progress", run.tsx swallowed it and no terminal audit was
  // written. The provider holds the wake reply, so the signal lands mid-turn by
  // construction instead of racing the frame.
  const cwd = dir();
  const home = dir();
  let wakeStarted = false;
  let release = (): void => {};
  const held = new Promise<void>((resolveHold) => { release = resolveHold; });
  const usage = { prompt_tokens: 10, completion_tokens: 5 };
  const final = (content: string): Response => Response.json({ choices: [{ message: { content } }], usage });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
    const url = new URL(req.url);
    if (req.method === "GET" || url.pathname.endsWith("/models")) return Response.json({ data: [{ id: "m1" }] });
    const body = (await req.json()) as { messages?: Array<{ role: string; content: unknown }> };
    const last = body.messages?.at(-1);
    const content = typeof last?.content === "string" ? last.content : "";
    if (last?.role === "user" && content.includes("<background-result>")) {
      wakeStarted = true;
      await held;
      return final("WAKE-LATE");
    }
    if (last?.role === "user" && content.includes("CHILD-OK")) return final("child-ok");
    if (last?.role === "tool") return final("PARENT-OK");
    return Response.json({ choices: [{ message: { content: "", tool_calls: [{
      id: "c1", type: "function",
      function: { name: "subagent", arguments: JSON.stringify({ agent: "general", description: "delegate", prompt: "CHILD-OK", background: true }) },
    }] } }], usage });
  } });
  writeFileSync(join(cwd, "astro.config.json"), JSON.stringify({
    providers: { p: { kind: "openai-compat", baseUrl: `http://127.0.0.1:${server.port}/v1`, credentialRef: "KEY" } },
    models: [{ provider: "p", id: "m1", tags: ["writing-code"], context: 8192,
      price: { inputPerM: 1, outputPerM: 1, fonte: "t", verificado: false } }],
    agent: { model: "p/m1", maxSteps: 4 },
    agents: { maxActive: 3 },
    permissions: { mode: "bypass" },
    paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
  }));
  saveHomeState({
    version: 1,
    trust: { folders: [canonicalFolder(cwd)] },
    migrations: { providers: true, trust: true },
    terms: { version: TERMS_VERSION, acceptedAt: new Date().toISOString() },
    shell: { version: SHELL_CONSENT_VERSION, acceptedAt: new Date().toISOString() },
  }, join(home, "state.json"));
  writeFileSync(join(cwd, "package.json"), JSON.stringify({
    name: "astro-wake-close-e2e", private: true,
    scripts: { dev: `bun --preload=${preload.replaceAll("\\", "/")} ${join(root, "src", "cli.ts").replaceAll("\\", "/")}` },
  }, null, 2));
  const proc = Bun.spawn(["bun", "run", "dev", "--no-global-config"], {
    cwd, stdin: "pipe", stdout: "pipe", stderr: "pipe",
    env: { ...stepEnv(process.env), KEY: "k", ASTRO_HOME: home, ASTRO_ALLOW_PRIVATE_URLS: "1", NO_COLOR: "1" },
  });
  let out = "";
  let err = "";
  void (async () => { for await (const chunk of proc.stdout) out += new TextDecoder().decode(chunk); })();
  void (async () => { for await (const chunk of proc.stderr) err += new TextDecoder().decode(chunk); })();
  const plain = (): string => stripAnsi(out);
  const waitFor = async (check: () => boolean, ms: number, label: string): Promise<void> => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (check()) return;
      await Bun.sleep(50);
    }
    if (!check()) throw timeoutEvidence(label, out, err, proc.exitCode, ms);
  };
  try {
    await waitFor(() => plain().includes("p/m1") || proc.exitCode !== null, 120_000, "boot");
    expect(proc.exitCode === null,
      `TUI boot failed; exit=${proc.exitCode}\nSTDOUT tail:\n${out.slice(-2000)}\nSTDERR tail:\n${err.slice(-2000)}`).toBe(true);
    await proc.stdin.write("delegue");
    await proc.stdin.flush();
    await Bun.sleep(150);
    await proc.stdin.write("\r");
    await proc.stdin.flush();
    // The wake request reached the provider and is held there: the session is busy.
    await waitFor(() => wakeStarted, 120_000, "wake start");
    await proc.stdin.write("\u0003");
    await proc.stdin.flush();
    await waitFor(() => proc.exitCode !== null, waitBudget, "ordered shutdown");
    expect(proc.exitCode).toBe(0);
  } finally {
    release();
    if (proc.exitCode === null) proc.kill();
    server.stop(true);
  }
  const auditPath = join(cwd, ".astro", "audit.jsonl");
  const readAudit = (): ReturnType<Auditor["readAll"]> => {
    try { return existsSync(auditPath) ? new Auditor(auditPath).readAll() : []; } catch { return []; }
  };
  await waitFor(() => readAudit().some((e) => e.tipo === "run.completed"), 30_000, "audit run.completed");
  expect(readAudit().filter((e) => e.tipo === "run.completed")).toHaveLength(1);
}, 900_000);

test("default-configuration runTask smoke: no runtime handle -> `subagent` filtered out, run succeeds (I-01)", async () => {
  const cwd = dir();
  const sentTools: string[][] = [];
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
    const url = new URL(req.url);
    if (req.method === "GET" || url.pathname.endsWith("/models")) return Response.json({ data: [{ id: "m1" }] });
    const body = (await req.json()) as { tools?: Array<{ function?: { name: string } }> };
    sentTools.push((body.tools ?? []).map((t) => t.function?.name ?? "?"));
    return Response.json({ choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
  } });
  try {
    const configPath = join(cwd, "astro.config.json");
    writeFileSync(configPath, JSON.stringify({
      providers: { p: { kind: "openai-compat", baseUrl: `http://127.0.0.1:${server.port}/v1`, credentialRef: "KEY" } },
      models: [{ provider: "p", id: "m1", tags: ["writing-code"], context: 8192 }],
      // `agent.tools` omitted on purpose: the default allowlist is exercised.
      agent: { model: "p/m1", maxSteps: 2 },
      paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
    }));
    const report = await runTask({ configPath, cwd, task: "smoke", env: testEnv({ KEY: "k" }) });
    expect(report.final).toBe("ok");
    expect(sentTools[0] ?? []).toContain("read_file");
    expect(sentTools[0] ?? []).not.toContain("subagent");
  } finally {
    server.stop(true);
  }
}, 30_000);
