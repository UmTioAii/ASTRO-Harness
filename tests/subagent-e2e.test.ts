/**
 * Task 10 of #680 (#805, spec §7): process-composition E2E through the real
 * `bun run dev` entrypoint (`bun src/cli.ts`, the `dev` script) with a fake TTY
 * preload, a gating mock provider and no real credentials.
 *
 * RED: before composition the `subagent` tool is unregistered, so the executor
 * denies both create calls, no child provider request ever overlaps and the
 * in-flight assertion below fails (two returned IDs alone do not pass).
 *
 * All temp state lives under the approved %TEMP%\\opencode directory.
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
import { composerHint } from "../src/tui/composer";
import { stepEnv } from "../scripts/release-check";
import { testEnv } from "./setup";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/** Fake-TTY preload shared with the packed smoke (#542): pipes pass as a terminal. */
const preload = join(root, "scripts", "packed-smoke-tty.ts");
const tempBase = join(tmpdir(), "opencode");
mkdirSync(tempBase, { recursive: true });
const dir = (): string => mkdtempSync(join(tempBase, "astro-subagent-e2e-"));

const stripAnsi = (text: string): string =>
  text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").replace(/\u001b\][^\u0007]*\u0007/g, "");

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
  const waitFor = async (check: () => boolean, ms: number): Promise<boolean> => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (check()) return true;
      await Bun.sleep(50);
    }
    return check();
  };

  try {
    // TUI boots on the fake TTY and shows the model; fail fast with the child's
    // own output if it dies before rendering (CI runners are slow, hence 120s).
    const booted = await waitFor(() => plain().includes("p/m1") || proc.exitCode !== null, 120_000);
    expect(booted && proc.exitCode === null,
      `TUI boot failed; exit=${proc.exitCode}\nSTDOUT tail:\n${out.slice(-2000)}\nSTDERR tail:\n${err.slice(-2000)}`).toBe(true);
    // Type the initial prompt (text and Enter as separate chunks, like a real TTY).
    await proc.stdin.write("delegue duas vezes");
    await proc.stdin.flush();
    await Bun.sleep(150);
    await proc.stdin.write("\r");
    await proc.stdin.flush();
    // Two child provider requests genuinely in flight before either is released.
    expect(await waitFor(() => gate.maxInFlight === 2, 90_000)).toBe(true);
    expect(gate.maxInFlight).toBe(2);
    // The registered tool reached the provider (RED: unregistered -> denied, overlap stays 0).
    expect(sentTools[0] ?? []).toContain("subagent");
    // Release the children: both settle and coalesce into a bounded wake turn.
    releaseAll();
    expect(await waitFor(() => wakeCount >= 1, 90_000)).toBe(true);
    expect(wakeCount).toBeLessThanOrEqual(2);
    for (const wake of wakePrompts) expect(Buffer.byteLength(wake, "utf8")).toBeLessThanOrEqual(32_768 + 1_024);
    // TUI rendering: parent final answer and the automatic wake turn are on screen.
    expect(await waitFor(() => plain().includes("PARENT-FINAL"), 90_000)).toBe(true);
    expect(await waitFor(() => plain().includes("WAKE-OK"), 90_000)).toBe(true);
    // Wait for the turn to go idle before Ctrl+C: closing while `#busy` throws
    // "turno em andamento" and `run.tsx` swallows it, so the close event is never
    // audited (the flake). The composer only renders the idle hint outside a
    // turn; stdout accumulates frames, so look after the LAST WAKE-OK frame and
    // require the wake count to stay stable for 1s (a coalesced second wake may
    // start right after the first settles).
    const idleAfterLastWake = (): boolean => {
      const text = plain();
      const index = text.lastIndexOf("WAKE-OK");
      return index >= 0 && text.slice(index).includes(composerHint(false).trim());
    };
    let lastWakes = -1;
    let stableSince = 0;
    const quiescentIdle = (): boolean => {
      if (wakeCount !== lastWakes) { lastWakes = wakeCount; stableSince = Date.now(); return false; }
      return idleAfterLastWake() && Date.now() - stableSince >= 1_000;
    };
    expect(await waitFor(quiescentIdle, 90_000)).toBe(true);
    // Clean shutdown: ctrl+c exits 0 (ordered close, no hang).
    await proc.stdin.write("\u0003");
    await proc.stdin.flush();
    const exit = await Promise.race([proc.exited, Bun.sleep(90_000).then(() => undefined)]);
    expect(exit).toBe(0);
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
  expect(await waitFor(() => readAudit().some((e) => e.tipo === "run.completed"), 30_000)).toBe(true);
  const audit = readAudit();
  expect(audit.filter((e) => e.tipo === "run.completed")).toHaveLength(1);
  expect(audit.some((e) => e.tipo === "subagent.admitted")).toBe(true);
  expect(audit.some((e) => e.tipo === "subagent.close" && (e.payload as { code?: string }).code === "close_timeout")).toBe(false);
  expect(JSON.stringify(audit)).not.toContain("CHILD-GATE");
  const ledgerPath = join(cwd, ".astro", "ledger.jsonl");
  if (existsSync(ledgerPath)) expect(readFileSync(ledgerPath, "utf8")).not.toContain("CHILD-GATE");
  void new Ledger(ledgerPath).readAll();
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
