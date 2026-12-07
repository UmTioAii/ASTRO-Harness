/**
 * Reusable subagent smoke (#680, Task 12): boots the real `bun run dev`
 * entrypoint (`bun src/cli.ts`) with the fake-TTY preload from the packed
 * smoke (#542) and a gating mock provider, then requires two background
 * `subagent` generations to be in flight at the provider at the same time
 * before either is released. Exits 0 only when every check passes.
 *
 * Usage: `bun run smoke:subagent`
 * Env: `SUBAGENT_SMOKE_WAIT_MS` / `SUBAGENT_SMOKE_BOOT_MS` shrink the wait
 * budget (used to demonstrate the RED against a pre-composition base, where
 * the `subagent` tool is unregistered and the overlap never happens).
 *
 * All temp state lives under the approved %TEMP%\opencode directory.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Auditor } from "../src/audit";
import { saveHomeState } from "../src/home-state";
import { Ledger } from "../src/ledger";
import { SHELL_CONSENT_VERSION } from "../src/shell-consent";
import { TERMS_VERSION } from "../src/terms";
import { canonicalFolder } from "../src/trust";
import { composerHint } from "../src/tui/composer";
import { removeWorkspace, writeConfig } from "../tests/integration/helpers";
import { stepEnv } from "./release-check";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/** Fake-TTY preload shared with the packed smoke (#542): pipes pass as a terminal. */
const preload = join(root, "scripts", "packed-smoke-tty.ts");
const tempBase = join(tmpdir(), "opencode");
mkdirSync(tempBase, { recursive: true });
const dir = (): string => mkdtempSync(join(tempBase, "astro-subagent-smoke-"));

/** Finite positive milliseconds, or the fallback for absent/garbage env values. */
const positiveMs = (value: string | undefined, fallback: number): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};
const waitMs = positiveMs(process.env.SUBAGENT_SMOKE_WAIT_MS, 90_000);
const bootMs = positiveMs(process.env.SUBAGENT_SMOKE_BOOT_MS, 120_000);

const stripAnsi = (text: string): string =>
  text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").replace(/\u001b\][^\u0007]*\u0007/g, "");

interface Gate { inFlight: number; maxInFlight: number; waiters: Array<() => void> }

const failures: string[] = [];
const check = (name: string, ok: boolean, detail = ""): void => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail === "" ? "" : ` — ${detail}`}`);
  if (!ok) failures.push(name);
};

async function main(): Promise<void> {
  const cwd = dir();
  const home = dir();
  let childProc: Bun.Subprocess<"pipe", "pipe", "pipe"> | undefined;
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
    // Child generation: gated until the smoke releases it (tracks real overlap).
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

  try {
    writeConfig(cwd, {
      providers: { p: { kind: "openai-compat", baseUrl: `http://127.0.0.1:${server.port}/v1`, credentialRef: "KEY" } },
      models: [{ provider: "p", id: "m1", tags: ["writing-code"], context: 8192,
        price: { inputPerM: 1, outputPerM: 1, fonte: "t", verificado: false } }],
      // `agent.tools` omitted: the default allowlist is exercised; no `spawn` section.
      agent: { model: "p/m1", maxSteps: 6 },
      agents: { maxActive: 3 },
      permissions: { mode: "bypass" },
      paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
    });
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
      name: "astro-subagent-smoke", private: true,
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
    childProc = proc;
    let out = "";
    let err = "";
    void (async () => { for await (const chunk of proc.stdout) out += new TextDecoder().decode(chunk); })();
    void (async () => { for await (const chunk of proc.stderr) err += new TextDecoder().decode(chunk); })();
    const plain = (): string => stripAnsi(out);
    const waitFor = async (cond: () => boolean, ms: number): Promise<boolean> => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (cond()) return true;
        await Bun.sleep(50);
      }
      return cond();
    };

    // TUI boots on the fake TTY and shows the model; fail fast with the child's
    // own output if it dies before rendering.
    const booted = await waitFor(() => plain().includes("p/m1") || proc.exitCode !== null, bootMs);
    check("tui-boot", booted && proc.exitCode === null,
      booted ? "" : `exit=${proc.exitCode}\nSTDOUT tail:\n${out.slice(-2000)}\nSTDERR tail:\n${err.slice(-2000)}`);
    if (!(booted && proc.exitCode === null)) return;
    // Type the initial prompt (text and Enter as separate chunks, like a real TTY).
    await proc.stdin.write("delegate twice");
    await proc.stdin.flush();
    await Bun.sleep(150);
    await proc.stdin.write("\r");
    await proc.stdin.flush();
    // Two child provider requests genuinely in flight before either is released:
    // this is the core acceptance — two returned IDs alone do not pass.
    const overlapped = await waitFor(() => gate.maxInFlight === 2, waitMs);
    check("provider-overlap", overlapped && gate.maxInFlight === 2, `maxInFlight=${gate.maxInFlight}`);
    // The registered tool reached the provider (pre-composition it is denied, overlap stays 0).
    check("subagent-tool-sent", (sentTools[0] ?? []).includes("subagent"), `tools=${(sentTools[0] ?? []).join(",")}`);
    // Release the children: both settle and coalesce into a bounded wake turn.
    releaseAll();
    const woke = await waitFor(() => wakeCount >= 1, waitMs);
    check("automatic-wake", woke, `wakeCount=${wakeCount}`);
    check("wake-bounded", wakeCount >= 1 && wakeCount <= 2, `wakeCount=${wakeCount}`);
    const wakeSizeOk = wakePrompts.every((wake) => Buffer.byteLength(wake, "utf8") <= 32_768 + 1_024);
    check("wake-size-bounded", wakePrompts.length > 0 && wakeSizeOk,
      `max=${Math.max(0, ...wakePrompts.map((w) => Buffer.byteLength(w, "utf8")))}`);
    // TUI rendering: parent final answer and the automatic wake turn are on screen.
    check("parent-final-rendered", await waitFor(() => plain().includes("PARENT-FINAL"), waitMs));
    check("wake-rendered", await waitFor(() => plain().includes("WAKE-OK"), waitMs));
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
    check("turn-idle", await waitFor(quiescentIdle, waitMs));
    // Clean shutdown: ctrl+c exits 0 (ordered close, no hang).
    await proc.stdin.write("\u0003");
    await proc.stdin.flush();
    const exit = await Promise.race([proc.exited, Bun.sleep(waitMs).then(() => undefined)]);
    check("clean-shutdown", exit === 0, `exit=${exit ?? "timeout"}`);

    // Audit/ledger stay hash-only; the epoch close is clean (no close_timeout).
    // The close event is fsynced before the process exits, but poll as a safety
    // net: a late write must not be missed and a swallowed close must still fail
    // here with the named check. A torn trailing line reads as "not yet".
    const auditPath = join(cwd, ".astro", "audit.jsonl");
    const readAudit = (): ReturnType<Auditor["readAll"]> => {
      try { return existsSync(auditPath) ? new Auditor(auditPath).readAll() : []; } catch { return []; }
    };
    const closed = await waitFor(() => readAudit().some((e) => e.tipo === "run.completed"), waitMs);
    const audit = readAudit();
    check("audit-single-run", closed && audit.filter((e) => e.tipo === "run.completed").length === 1);
    check("audit-subagent-admitted", audit.some((e) => e.tipo === "subagent.admitted"));
    check("audit-no-close-timeout",
      !audit.some((e) => e.tipo === "subagent.close" && (e.payload as { code?: string }).code === "close_timeout"));
    check("audit-hash-only", !JSON.stringify(audit).includes("CHILD-GATE"));
    const ledgerPath = join(cwd, ".astro", "ledger.jsonl");
    check("ledger-hash-only", !existsSync(ledgerPath) || !readFileSync(ledgerPath, "utf8").includes("CHILD-GATE"));
    // Parse the ledger like the e2e does: a malformed record must fail the smoke.
    let ledgerReadable = true;
    try { void new Ledger(ledgerPath).readAll(); } catch { ledgerReadable = false; }
    check("ledger-readable", ledgerReadable);
  } finally {
    releaseAll();
    // Kill and await the child before deleting its workspaces (same as the e2e):
    // on Windows a live child can keep cwd handles and make removal fail EPERM/EBUSY.
    if (childProc !== undefined && childProc.exitCode === null) {
      childProc.kill();
      await childProc.exited.catch(() => undefined);
    }
    server.stop(true);
    removeWorkspace(cwd);
    removeWorkspace(home);
  }
}

await main();
if (failures.length > 0) {
  console.error(`subagent-smoke: ${failures.length} check(s) failed: ${failures.join(", ")}`);
  process.exit(1);
}
console.log("subagent-smoke ok: two gated subagent provider requests overlapped through `bun run dev`");
process.exit(0);
