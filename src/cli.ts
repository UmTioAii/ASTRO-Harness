#!/usr/bin/env bun
import { runTask, type RunReport, createProvider } from "./core/app";
import { installCancellation } from "./signal";
import { validateAllowlistFlags, type AllowlistFlags, type CliAllowlists } from "./allowlists";
import { AllowlistInvalidError } from "./path-class";
import { denyDisplayPath, isPermissionMode, nonInteractiveApprover, type PermissionMode } from "./permissions";
import { defaultArgs, isInteractive, routeArgv } from "./cli-default";
import { versionLine } from "./version";
import { validateConfig, writeConfigFileAtomic } from "./core/config";
import { loadEffectiveConfig, loadProjectConfig, projectLayerRefs } from "./providers/profiles";
import { ProfileManager } from "./providers/profile-manager";
import { formatVaultImport, importVaultCredential } from "./providers/vault-import";
import { formatCodexLogout, logoutCodex } from "./providers/codex-logout";
import { Ledger } from "./ledger";
import { formatHandoffShow } from "./handoff/lifecycle";
import { formatCostByAgent } from "./team";
import { Registry } from "./core/registry";
import { formatPoolList } from "./pool";
import { formatAgentsList } from "./agent-manager";
import { formatLocksList, releaseLocks, summarizeLocks } from "./locks";
import { Auditor } from "./audit";
import { buildModelCatalog, formatModelCatalog, formatSeedList } from "./model-catalog";
import { PROVIDER_CATALOG } from "./providers/catalog";
import { evalFailsThreshold, runEval, writeBaseline, type EvalReport } from "./eval/harness";
import { formatBenchTable, runBenchmark, selectBenchModels } from "./eval/bench";
import { Metrics, startMetricsServer } from "./metrics";
import { formatBudgetEstimate } from "./budget";
import { replayRun } from "./replay";
import { AgentSession } from "./chat/agent-session";
import { runRepl } from "./chat/repl";
import { createSubagentProcessRuntime } from "./subagents/execution";
import type { SubagentRuntime } from "./subagents/runtime";
import { chatApprovers } from "./chat/approvers";
import type { NodeReplIO } from "./chat/node-io";
import { runHealthCheck, runPoolHealthCheck, formatProvidersList, testProvider } from "./health";
import { Vault, vaultPath } from "./vault";
import { applyFixes, doctorJson, exitCode as doctorExitCode, renderReport, runDoctor } from "./doctor";
import { GitHubConfigRegistry, prepareConfigForPush, preparePulledConfig } from "./config-share";
import { migrateConfigFile } from "./core/config-migrate";
import { runSkillsCommand } from "./skills/cli";
import { runMcpCommand } from "./mcp/cli";
import { cliErrorLine } from "./cli-error";
import { projectDataDir } from "./home-layout";
import { astroHomePath } from "./astro-home";
import { resolve } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import type { SwapApprover } from "./approval";
import type { BudgetChoice, BudgetDecider, BudgetStatus } from "./budget";
import { trustChoice, trustPrompt, type TrustAsk } from "./trust";
import { ttyTermsAsk, TERMS_UNATTENDED_NOTICE } from "./terms";
import { ttyShellConsentAsk } from "./shell-consent";
import { bootChat } from "./chat/boot";
import { runSetup, ttySetupIO } from "./chat/setup";
import { continueTask, findCheckpointAgents, loadCheckpoint, type NoProgressDecider } from "./loop-guard";

/** Aprovação interativa de troca (F-19); sem TTY retorna undefined (runtime nega/pending). */
function ttyApprover(): SwapApprover | undefined {
  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) return undefined;
  return async (request) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const from = `${request.from.provider}/${request.from.model ?? "?"}`;
      const to = `${request.to.provider}/${request.to.model ?? "?"}`;
      const cost = request.costDeltaUsd === undefined || request.costDeltaUsd === null
        ? ""
        : `; cost Δ US$${request.costDeltaUsd.toFixed(2)}/1M`;
      const caps = request.capabilityDelta === undefined || request.capabilityDelta.length === 0
        ? ""
        : `; capabilities ${request.capabilityDelta.join(",")}`;
      const answer = await new Promise<boolean>((resolve) => {
        // Stream encerrado sem resposta (EOF/Ctrl-D) nega em vez de pendurar
        rl.once("close", () => resolve(false));
        rl.question(`identity swap: ${from} → ${to} (reason: ${request.reason}${cost}${caps}). approve? [y/N] `,
          (input) => resolve(/^(s|sim|y|yes)$/i.test(input.trim())));
      });
      return answer;
    } finally {
      rl.close();
    }
  };
}

/** Decisor interativo de budget (B4, D-30); sem TTY retorna undefined (não interativo). */
function ttyBudgetDecider(): BudgetDecider | undefined {
  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) return undefined;
  return async (status, context) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const limit = status.limitUsd === null ? "no limit" : `US$ ${status.limitUsd}`;
      const answer = await new Promise<string>((resolve) => {
        rl.once("close", () => resolve("p")); // EOF nega/para
        rl.question(`budget exhausted (${status.estimate} / ${limit}). [c] continue, [l] lower effort, [a] raise limit, [p] stop? `, resolve);
      });
      const choice = answer.trim().toLowerCase();
      if (choice.startsWith("a")) {
        return askBudgetRaise(rl, status, context?.committedUsd ?? status.spentUsd ?? 0);
      }
      return choice.startsWith("c") ? "continue_same" : choice.startsWith("l") ? "lower_effort" : "stop";
    } finally {
      rl.close();
    }
  };
}

/** Pergunta uma linha; EOF resolve vazio (o chamador trata como parar). */
function askBudgetLine(rl: ReturnType<typeof createInterface>, question: string): Promise<string> {
  return new Promise<string>((resolve) => {
    rl.once("close", () => resolve(""));
    rl.question(question, resolve);
  });
}

/**
 * Aumento aprovado (D-30): pede valor absoluto acima do gasto e do limite;
 * acima do teto exige `CONFIRMAR` e um novo teto maior. Inválido repete.
 */
async function askBudgetRaise(
  rl: ReturnType<typeof createInterface>,
  status: BudgetStatus,
  committedUsd: number,
): Promise<BudgetChoice> {
  const committed = committedUsd;
  const ceiling = status.hardCeilingUsd ?? null;
  const oldLimit = status.limitUsd === null ? "no limit" : `US$ ${status.limitUsd}`;
  for (;;) {
    const raw = (await askBudgetLine(rl,
      `new absolute limit in US$ (current spend + reserve US$ ${committed.toFixed(6)}, current limit ${oldLimit}): `)).trim();
    if (raw === "") return "stop";
    const value = Number(raw.replace(",", "."));
    if (!Number.isFinite(value) || value <= committed || (status.limitUsd !== null && value <= status.limitUsd)) {
      process.stdout.write("the value must be greater than the current spend + reserve and the current limit\n");
      continue;
    }
    if (ceiling === null || value <= ceiling) {
      return { choice: "raise", limitUsd: value };
    }
    const confirmed = (await askBudgetLine(rl,
      `the value exceeds the physical ceiling US$ ${ceiling}; type CONFIRMAR to raise the ceiling: `)).trim();
    if (confirmed !== "CONFIRMAR") return "stop";
    for (;;) {
      const rawCeiling = (await askBudgetLine(rl,
        `new absolute ceiling in US$ (greater than US$ ${ceiling} and >= the new limit): `)).trim();
      if (rawCeiling === "") return "stop";
      const nextCeiling = Number(rawCeiling.replace(",", "."));
      if (!Number.isFinite(nextCeiling) || nextCeiling <= ceiling || nextCeiling < value || nextCeiling <= committed) {
        process.stdout.write("the ceiling must be greater than the current one and at least the new limit\n");
        continue;
      }
      return { choice: "raise", limitUsd: value, hardCeilingUsd: nextCeiling, confirmedCeiling: true };
    }
  }
}

/** Pergunta de trust da pasta (I-11, #267); sem TTY retorna undefined (run prossegue sem persistir). */
function ttyTrustAsk(): TrustAsk | undefined {
  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) return undefined;
  return async (cwd) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      // EOF (Ctrl-D) = não confiar
      return trustChoice(await new Promise<string>((resolve) => {
        rl.once("close", () => resolve(""));
        rl.question(trustPrompt(cwd), resolve);
      }));
    } finally {
      rl.close();
    }
  };
}

/** Decisor TTY de não-progresso do loop (L6, #135); sem TTY retorna undefined (para seguro). */
function ttyNoProgressDecider(): NoProgressDecider | undefined {
  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) return undefined;
  return async (info) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      // EOF (Ctrl-D) = não continuar
      const answer = await new Promise<string>((resolve) => {
        rl.once("close", () => resolve(""));
        rl.question(`no progress for ${info.segments} segments (step ${info.step}). continue? [y/N] `, resolve);
      });
      return /^(s|sim|y|yes)$/i.test(answer.trim());
    } finally {
      rl.close();
    }
  };
}

/** Agente dono do checkpoint a continuar; exige --agent quando há mais de um. */
function resolveContinueAgent(cwd: string, run: string): string {
  const agents = findCheckpointAgents(cwd, run);
  if (agents.length === 0) throw new Error(`checkpoint not found for run "${run}"`);
  if (agents.length > 1) {
    throw new Error(`run "${run}" has checkpoints from multiple agents (${agents.join(", ")}); use --agent`);
  }
  return agents[0]!;
}

const USAGE = `Usage:
  astro  (opens the TUI in an interactive terminal; without a TTY prints this help)
  astro run "<request>" [--config <path>] [--cwd <dir>] [--provider <name>] [--permission-mode <mode>]
  astro eval [--threshold <0..1>] [--golden <dir>] [--report <path>] [--baseline <path>] [--write-baseline]
  astro bench [--config <path>] [--models <filter>] [--runs <n>] [--out <dir>] [--require-filter]
  astro serve [--port <n>]
  astro replay <run-id> --task "<request>" [--config <path>] [--cwd <dir>]
  astro chat [--config <path>] [--cwd <dir>] [--provider <name>] [--permission-mode <mode>] [--artifact-root <dir>]
  astro setup [--yes] [--config <path>]
  astro resume <run-id> --task "<request>" [--config <path>] [--cwd <dir>]
  astro continue <run-id> [--task "<request>"] [--agent <name>] [--config <path>] [--cwd <dir>]
  astro health [--config <path>]
  astro doctor [--json] [--fix] [--online] [--artifact-root <path>]
  astro providers <health|list|test|vault-import|logout> [name] [--config <path>]
  astro providers vault-import <provider> [--apply] [--allow-plain] [--config <path>]
  astro handoff show <handoff_id> [--config <path>]
  astro cost --by-agent [--config <path>]
  astro pool <list|health> [--config <path>]
  astro agents list [--config <path>]
  astro locks [release <run>] [--agent <name>] [--force] [--json] [--config <path>]
  astro models list [--config <path>] [--seeds] [--json]
  astro config <push|pull> <org/project> [--registry <owner/repo>] [--config <path>] [--token <t>] [--allow-plugins]
  astro config migrate [--config <path>] [--apply]
  astro skills <list|show|validate|install|remove|verify> [--user] [--force]
  astro mcp <list|test <server> <tool>> [--args <json>] [--config <path>]
  astro --help | help
  astro --version

Options:
  --config <path>  Astro configuration (default: astro.config.json)
  --provider <name> active provider (default: store/env/agent.model)
  --cwd <dir>      agent working directory (default: current directory)
  --permission-mode <bypass|allow-edits|ask>  tool gate mode (overrides permissions.mode)
  --artifact-root <dir>     image artifact store root (chat/TUI only)
  --allow-critical <path>   releases a configurable hard-block path (repeatable, max 64; requires --i-understand; run/chat/TUI only)
  --allow-sensitive <glob>  declares a glob as sensitive (repeatable, max 64; run/chat/TUI only)
  --i-understand            confirms reading --allow-critical (required in the same invocation)
  --no-global-config        ignores the global layer ($ASTRO_HOME/config.json)
  --help           shows this text

Eval:
  --threshold <0..1>   minimum pass rate (default: 0.85)
  --golden <dir>       golden dataset directory (default: eval/golden)
  --report <path>      writes the JSON report to the path
  --baseline <path>    baseline for regression detection (default: eval/baseline.json)
  --write-baseline     writes a baseline from this run

Bench:
  --models <filter>    a term without "/" matches the exact provider; with "/" it is a substring of provider/model; a comma separates terms
  --runs <n>           suite repetitions (default: 1)
  --out <dir>          report directory (default: eval)
  --require-filter     fails if the filter has no alphanumeric term or selects every model`;

class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

interface RunCommand {
  task: string;
  configPath: string;
  cwd?: string;
  provider?: string;
  /** `--permission-mode`: vence a config (CLI > config > ask). */
  permissionMode?: PermissionMode;
  /** Flags de allowlist (ADR-0027 slice 5a); validadas antes do run. */
  allowlistFlags?: AllowlistFlags;
}

interface EvalCommand {
  threshold: number;
  goldenRoot: string;
  reportPath?: string;
  baselinePath: string;
  writeBaseline: boolean;
}

interface BenchCommand {
  configPath: string;
  models?: string;
  runs: number;
  outDir: string;
  requireFilter: boolean;
}

interface ServeCommand {
  port: number;
}

interface ReplayCommand {
  runId: string;
  task: string;
  configPath: string;
  cwd?: string;
}

interface ResumeCommand extends ReplayCommand {}

interface ContinueCommand {
  runId: string;
  configPath: string;
  cwd?: string;
  task?: string;
  agent?: string;
}

interface ChatCommand {
  configPath: string;
  cwd?: string;
  provider?: string;
  configExplicit: boolean;
  permissionMode?: PermissionMode;
  /** `--artifact-root`: raiz do artifact store de imagens (ADR-0026). */
  artifactRoot?: string;
  /** Flags de allowlist (ADR-0027 slice 5a); validadas antes do run. */
  allowlistFlags?: AllowlistFlags;
}

interface TuiCommand {
  configPath: string;
  cwd?: string;
  provider?: string;
  configExplicit: boolean;
  permissionMode?: PermissionMode;
  /** `--artifact-root`: raiz do artifact store de imagens (ADR-0026). */
  artifactRoot?: string;
  /** Flags de allowlist (ADR-0027 slice 5a); validadas antes do run. */
  allowlistFlags?: AllowlistFlags;
}

interface HealthCommand {
  configPath: string;
}

interface DoctorCommand {
  json: boolean;
  fix: boolean;
  online: boolean;
  /** `--artifact-root`: mesma precedência flag > env do chat/tui (ADR-0026). */
  artifactRoot?: string;
}

interface ProvidersCommand {
  action: "health" | "list" | "test" | "vault-import" | "logout";
  name?: string;
  configPath: string;
  apply?: boolean;
  allowPlain?: boolean;
}

interface PoolCommand {
  action: "list" | "health";
  configPath: string;
}

interface AgentsCommand {
  action: "list";
  configPath: string;
}

interface LocksCommand {
  action: "list" | "release";
  run?: string;
  agent?: string;
  force: boolean;
  json: boolean;
  configPath: string;
}

interface ModelsCommand {
  action: "list";
  configPath: string;
  seeds: boolean;
  json: boolean;
}

interface HandoffShowCommand {
  handoffId: string;
  configPath: string;
}

interface CostCommand {
  configPath: string;
}

interface ConfigShareCommand {
  action: "push" | "pull";
  name: string;
  registry?: string;
  configPath: string;
  token?: string;
  allowPlugins?: boolean;
}

/** `astro config migrate` (ADR-0028): CLI-only, dry-run por default. */
interface ConfigMigrateCommand {
  configPath: string;
  apply: boolean;
}

type ParsedCommand =
  | { kind: "help" }
  | { kind: "version" }
  | { kind: "run"; options: RunCommand }
  | { kind: "eval"; options: EvalCommand }
  | { kind: "bench"; options: BenchCommand }
  | { kind: "serve"; options: ServeCommand }
  | { kind: "replay"; options: ReplayCommand }
  | { kind: "resume"; options: ResumeCommand }
  | { kind: "continue"; options: ContinueCommand }
  | { kind: "chat"; options: ChatCommand }
  | { kind: "tui"; options: TuiCommand }
  | { kind: "health"; options: HealthCommand }
  | { kind: "setup"; options: { configPath: string; yes: boolean; configExplicit: boolean } }
  | { kind: "doctor"; options: DoctorCommand }
  | { kind: "providers"; options: ProvidersCommand }
  | { kind: "pool"; options: PoolCommand }
  | { kind: "agents"; options: AgentsCommand }
  | { kind: "locks"; options: LocksCommand }
  | { kind: "models"; options: ModelsCommand }
  | { kind: "handoff"; options: HandoffShowCommand }
  | { kind: "cost"; options: CostCommand }
  | { kind: "config"; options: ConfigShareCommand }
  | { kind: "config-migrate"; options: ConfigMigrateCommand }
  | { kind: "skills"; args: string[] }
  | { kind: "mcp"; args: string[] };

/** Parser comum de `replay`/`resume` (run-id posicional + --task/--config/--cwd). */
function parseReplayLike(command: "replay" | "resume", rest: string[]): ReplayCommand {
  let configPath = "astro.config.json";
  let cwd: string | undefined;
  let runId: string | undefined;
  let task: string | undefined;
  const seen = new Set<string>();
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] as string;
    if (arg === "--config" || arg === "--cwd" || arg === "--task") {
      if (seen.has(arg)) throw new UsageError(`${arg} duplicated`);
      seen.add(arg);
      const value = rest.at(i + 1);
      if (value === undefined || value.startsWith("-")) throw new UsageError(`missing value for ${arg}`);
      i++;
      if (arg === "--config") configPath = value;
      else if (arg === "--cwd") cwd = value;
      else task = value;
      continue;
    }
    if (arg.startsWith("-")) throw new UsageError(`unknown option: "${arg}"`);
    if (runId !== undefined) throw new UsageError(`unexpected argument: "${arg}"`);
    runId = arg;
  }
  if (runId === undefined) throw new UsageError(`missing run id; use: ${command} <run-id> --task "<request>"`);
  if (task === undefined) throw new UsageError(`missing task; use: ${command} <run-id> --task "<request>"`);
  return { runId, task, configPath, ...(cwd === undefined ? {} : { cwd }) };
}

/** Parser de `continue`: run-id posicional, task opcional, agent opcional. */
function parseContinue(rest: string[]): ContinueCommand {
  let configPath = "astro.config.json";
  let cwd: string | undefined;
  let runId: string | undefined;
  let task: string | undefined;
  let agent: string | undefined;
  const seen = new Set<string>();
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] as string;
    if (arg === "--config" || arg === "--cwd" || arg === "--task" || arg === "--agent") {
      if (seen.has(arg)) throw new UsageError(`${arg} duplicated`);
      seen.add(arg);
      const value = rest.at(i + 1);
      if (value === undefined || value.startsWith("-")) throw new UsageError(`missing value for ${arg}`);
      i++;
      if (arg === "--config") configPath = value;
      else if (arg === "--cwd") cwd = value;
      else if (arg === "--task") task = value;
      else agent = value;
      continue;
    }
    if (arg.startsWith("-")) throw new UsageError(`unknown option: "${arg}"`);
    if (runId !== undefined) throw new UsageError(`unexpected argument: "${arg}"`);
    runId = arg;
  }
  if (runId === undefined) {
    throw new UsageError(`missing run id; use: continue <run-id> [--task "<request>"]`);
  }
  return {
    runId,
    configPath,
    ...(cwd === undefined ? {} : { cwd }),
    ...(task === undefined ? {} : { task }),
    ...(agent === undefined ? {} : { agent }),
  };
}

/** Valor de `--permission-mode` validado; vence a config (CLI > config > ask). */
function permissionModeValue(arg: string, value: string | undefined): PermissionMode {
  if (value === undefined || value.startsWith("-")) throw new UsageError(`missing value for ${arg}`);
  if (!isPermissionMode(value)) {
    throw new UsageError(`--permission-mode accepts "bypass", "allow-edits" or "ask"`);
  }
  return value;
}

/** Coleta flags de allowlist repetíveis (ADR-0027 s5a); só run/chat/tui chegam aqui — nos demais caem em "opção desconhecida". */
function collectAllowlistArg(arg: string, rest: string[], i: number, flags: AllowlistFlags): number | undefined {
  if (arg === "--allow-critical" || arg === "--allow-sensitive") {
    const value = rest.at(i + 1);
    if (value === undefined || value.startsWith("-")) throw new UsageError(`missing value for ${arg}`);
    (arg === "--allow-critical" ? flags.allowCriticalRaw : flags.allowSensitiveRaw).push(value);
    return i + 1;
  }
  if (arg === "--i-understand") {
    flags.iUnderstand = true;
    return i;
  }
  return undefined;
}

/** `--i-understand` sem `--allow-critical` na mesma invocação é erro de uso. */
function checkAllowlistPairing(flags: AllowlistFlags): void {
  if (flags.iUnderstand && flags.allowCriticalRaw.length === 0) {
    throw new UsageError("--i-understand is only valid together with --allow-critical in the same invocation");
  }
}

/**
 * Parser comum de `chat` e da TUI (`astro`/`astro --config ...`): as duas
 * sessões aceitam exatamente as mesmas flags.
 */
function parseInteractive(rest: string[]): ChatCommand {
  let configPath = "astro.config.json";
  let cwd: string | undefined;
  let provider: string | undefined;
  let permissionMode: PermissionMode | undefined;
  let configExplicit = false;
  let artifactRoot: string | undefined;
  const allowlistFlags: AllowlistFlags = { allowCriticalRaw: [], allowSensitiveRaw: [], iUnderstand: false };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] as string;
    if (arg === "--artifact-root") {
      const value = rest.at(i + 1);
      if (value === undefined || value.startsWith("-") || value.trim() === "") {
        throw new UsageError(`missing value for ${arg}`);
      }
      i++;
      artifactRoot = value;
      continue;
    }
    if (arg === "--config" || arg === "--cwd" || arg === "--provider" || arg === "--permission-mode") {
      const value = rest.at(i + 1);
      if (value === undefined || value.startsWith("-")) throw new UsageError(`missing value for ${arg}`);
      i++;
      if (arg === "--config") { configPath = value; configExplicit = true; }
      else if (arg === "--cwd") cwd = value;
      else if (arg === "--permission-mode") permissionMode = permissionModeValue(arg, value);
      else provider = value;
      continue;
    }
    const next = collectAllowlistArg(arg, rest, i, allowlistFlags);
    if (next !== undefined) { i = next; continue; }
    throw new UsageError(`unknown option: "${arg}"`);
  }
  checkAllowlistPairing(allowlistFlags);
  return {
    configPath,
    configExplicit,
    ...(cwd === undefined ? {} : { cwd }),
    ...(provider === undefined ? {} : { provider }),
    ...(permissionMode === undefined ? {} : { permissionMode }),
    ...(artifactRoot === undefined ? {} : { artifactRoot }),
    ...(allowlistFlags.allowCriticalRaw.length > 0 || allowlistFlags.allowSensitiveRaw.length > 0 || allowlistFlags.iUnderstand ? { allowlistFlags } : {}),
  };
}

function parseArgs(argv: string[]): ParsedCommand {
  // Rota decidida sem efeito colateral (`routeArgv`, #543): argv vazio e argv só
  // de flags abrem a TUI; sem TTY, `defaultArgs` troca por `--help` antes de
  // chegar aqui; `tui` não existe mais como comando.
  const route = routeArgv(argv);
  if (route.kind === "help") return { kind: "help" };
  if (route.kind === "version") return { kind: "version" };
  if (route.kind === "tui") {
    return {
      kind: "tui",
      options: route.options.length === 0
        ? { configPath: "astro.config.json", configExplicit: false }
        : parseInteractive(route.options),
    };
  }
  const { command, rest } = route;
  const commands = ["run", "eval", "bench", "serve", "replay", "resume", "continue", "chat", "health", "doctor", "providers", "handoff", "cost", "pool", "agents", "locks", "models", "config", "skills", "mcp", "setup"];
  if (command !== undefined && !commands.includes(command)) {
    throw new UsageError(`unknown command: "${command}"`);
  }

  if (command === "providers") {
    let configPath = "astro.config.json";
    let action: "health" | "list" | "test" | "vault-import" | "logout" | undefined;
    let name: string | undefined;
    let apply = false;
    let allowPlain = false;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i] as string;
      if (arg === "--config") {
        const value = rest.at(i + 1);
        if (value === undefined || value.startsWith("-")) {
          throw new UsageError("missing value for --config");
        }
        i++;
        configPath = value;
        continue;
      }
      if (arg === "--apply") {
        apply = true;
        continue;
      }
      if (arg === "--allow-plain") {
        allowPlain = true;
        continue;
      }
      if (arg.startsWith("-")) {
        throw new UsageError(`unknown option: "${arg}"`);
      }
      if (action === undefined && (arg === "health" || arg === "list" || arg === "test" || arg === "vault-import" || arg === "logout")) {
        action = arg;
        continue;
      }
      if ((action === "test" || action === "vault-import" || action === "logout") && name === undefined) {
        name = arg;
        continue;
      }
      throw new UsageError(`unexpected argument: "${arg}"`);
    }
    if (action === undefined) {
      throw new UsageError("use: providers <health|list|test|vault-import|logout> [name] [--config <path>]");
    }
    if (action === "test" && name === undefined) {
      throw new UsageError("use: providers test <provider> [--config <path>]");
    }
    if (action === "vault-import" && name === undefined) {
      throw new UsageError("use: providers vault-import <provider> [--apply] [--allow-plain] [--config <path>]");
    }
    if ((apply || allowPlain) && action !== "vault-import") {
      throw new UsageError("--apply and --allow-plain are only valid for providers vault-import");
    }
    return {
      kind: "providers",
      options: {
        action,
        ...(name === undefined ? {} : { name }),
        configPath,
        ...(apply ? { apply: true } : {}),
        ...(allowPlain ? { allowPlain: true } : {}),
      },
    };
  }

  if (command === "cost") {
    let configPath = "astro.config.json";
    let byAgent = false;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i] as string;
      if (arg === "--config") {
        const value = rest.at(i + 1);
        if (value === undefined || value.startsWith("-")) {
          throw new UsageError("missing value for --config");
        }
        i++;
        configPath = value;
        continue;
      }
      if (arg === "--by-agent") {
        byAgent = true;
        continue;
      }
      throw new UsageError(`unknown option: "${arg}"`);
    }
    if (!byAgent) {
      throw new UsageError("use: cost --by-agent [--config <path>]");
    }
    return { kind: "cost", options: { configPath } };
  }

  if (command === "handoff") {
    let configPath = "astro.config.json";
    let handoffId: string | undefined;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i] as string;
      if (arg === "--config") {
        const value = rest.at(i + 1);
        if (value === undefined || value.startsWith("-")) {
          throw new UsageError("missing value for --config");
        }
        i++;
        configPath = value;
        continue;
      }
      if (arg.startsWith("-")) {
        throw new UsageError(`unknown option: "${arg}"`);
      }
      if (arg === "show") continue;
      if (handoffId !== undefined) {
        throw new UsageError(`unexpected argument: "${arg}"`);
      }
      handoffId = arg;
    }
    if (handoffId === undefined) {
      throw new UsageError("use: handoff show <handoff_id> [--config <path>]");
    }
    return { kind: "handoff", options: { handoffId, configPath } };
  }

  if (command === "config") {
    let action: "push" | "pull" | "migrate" | undefined;
    let name: string | undefined;
    let registry: string | undefined;
    let configPath = "astro.config.json";
    let token: string | undefined;
    let allowPlugins = false;
    let apply = false;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i] as string;
      if (arg === "--allow-plugins") {
        allowPlugins = true;
        continue;
      }
      if (arg === "--apply") {
        apply = true;
        continue;
      }
      if (arg === "--registry" || arg === "--config" || arg === "--token") {
        const value = rest.at(i + 1);
        if (value === undefined || value.startsWith("-")) {
          throw new UsageError(`missing value for ${arg}`);
        }
        i++;
        if (arg === "--registry") registry = value;
        else if (arg === "--config") configPath = value;
        else token = value;
        continue;
      }
      if (arg.startsWith("-")) {
        throw new UsageError(`unknown option: "${arg}"`);
      }
      if (action === undefined && (arg === "push" || arg === "pull" || arg === "migrate")) {
        action = arg;
        continue;
      }
      if (name !== undefined) {
        throw new UsageError(`unexpected argument: "${arg}"`);
      }
      name = arg;
    }
    if (action === "migrate") {
      if (name !== undefined) {
        throw new UsageError(`unexpected argument: "${name}"`);
      }
      if (registry !== undefined || token !== undefined || allowPlugins) {
        throw new UsageError("--registry, --token and --allow-plugins are not valid for config migrate");
      }
      return { kind: "config-migrate", options: { configPath, apply } };
    }
    if (apply) {
      throw new UsageError("--apply is only valid for config migrate");
    }
    if (action === undefined || name === undefined) {
      throw new UsageError('use: config <push|pull|migrate> <org/project> [--registry <owner/repo>] [--allow-plugins]');
    }
    return {
      kind: "config",
      options: {
        action, name, configPath,
        ...(registry === undefined ? {} : { registry }),
        ...(token === undefined ? {} : { token }),
        ...(allowPlugins ? { allowPlugins } : {}),
      },
    };
  }

  if (command === "setup") {
    let configPath = "astro.config.json";
    let yes = false;
    let configExplicit = false;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i] as string;
      if (arg === "--yes" || arg === "-y") { yes = true; continue; }
      if (arg === "--config") {
        const value = rest.at(i + 1);
        if (value === undefined || value.startsWith("-")) throw new UsageError("missing value for --config");
        i++;
        configPath = value;
        configExplicit = true;
        continue;
      }
      throw new UsageError(`unknown option: "${arg}"`);
    }
    return { kind: "setup", options: { configPath, yes, configExplicit } };
  }

  if (command === "health") {
    let configPath = "astro.config.json";
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i] as string;
      if (arg === "--config") {
        const value = rest.at(i + 1);
        if (value === undefined || value.startsWith("-")) {
          throw new UsageError("missing value for --config");
        }
        i++;
        configPath = value;
        continue;
      }
      throw new UsageError(`unknown option: "${arg}"`);
    }
    return { kind: "health", options: { configPath } };
  }

  // `doctor` é diagnóstico local: não aceita --config (lê o config do cwd e o $ASTRO_HOME).
  if (command === "doctor") {
    let json = false;
    let fix = false;
    let online = false;
    let artifactRoot: string | undefined;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i] as string;
      if (arg === "--json") { json = true; continue; }
      if (arg === "--fix") { fix = true; continue; }
      if (arg === "--online") { online = true; continue; }
      if (arg === "--artifact-root") {
        const value = rest.at(i + 1);
        if (value === undefined || value.startsWith("-") || value.trim() === "") {
          throw new UsageError(`missing value for ${arg}`);
        }
        i++;
        artifactRoot = value;
        continue;
      }
      throw new UsageError(`unknown option: "${arg}"`);
    }
    return { kind: "doctor", options: { json, fix, online, ...(artifactRoot === undefined ? {} : { artifactRoot }) } };
  }

  if (command === "pool") {
    let configPath = "astro.config.json";
    let action: string | undefined;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i] as string;
      if (arg === "--config") {
        const value = rest.at(i + 1);
        if (value === undefined || value.startsWith("-")) {
          throw new UsageError("missing value for --config");
        }
        i++;
        configPath = value;
        continue;
      }
      if (arg.startsWith("-")) {
        throw new UsageError(`unknown option: "${arg}"`);
      }
      if (action !== undefined) {
        throw new UsageError(`unexpected argument: "${arg}"`);
      }
      action = arg;
    }
    if (action !== "list" && action !== "health") {
      throw new UsageError("use: pool <list|health> [--config <path>]");
    }
    return { kind: "pool", options: { action, configPath } };
  }

  if (command === "agents") {
    let configPath = "astro.config.json";
    let action: string | undefined;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i] as string;
      if (arg === "--config") {
        const value = rest.at(i + 1);
        if (value === undefined || value.startsWith("-")) {
          throw new UsageError("missing value for --config");
        }
        i++;
        configPath = value;
        continue;
      }
      if (arg.startsWith("-")) {
        throw new UsageError(`unknown option: "${arg}"`);
      }
      if (action !== undefined) {
        throw new UsageError(`unexpected argument: "${arg}"`);
      }
      action = arg;
    }
    if (action !== "list") {
      throw new UsageError("use: agents list [--config <path>]");
    }
    return { kind: "agents", options: { action: "list", configPath } };
  }

  if (command === "locks") {
    let configPath = "astro.config.json";
    let action: "list" | "release" = "list";
    let run: string | undefined;
    let agent: string | undefined;
    let force = false;
    let json = false;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i] as string;
      if (arg === "--config" || arg === "--agent") {
        const value = rest.at(i + 1);
        if (value === undefined || value.startsWith("-") || value.trim() === "") {
          throw new UsageError(`missing value for ${arg}`);
        }
        i++;
        if (arg === "--config") configPath = value;
        else agent = value;
        continue;
      }
      if (arg === "--force") {
        force = true;
        continue;
      }
      if (arg === "--json") {
        json = true;
        continue;
      }
      if (arg.startsWith("-")) {
        throw new UsageError(`unknown option: "${arg}"`);
      }
      if (arg === "release") {
        action = "release";
        continue;
      }
      if (action === "release" && run === undefined) {
        run = arg;
        continue;
      }
      throw new UsageError(`unexpected argument: "${arg}"`);
    }
    if (action === "release" && run === undefined) {
      throw new UsageError("use: locks release <run> [--agent <id>] [--force] [--config <path>]");
    }
    if (action === "list" && agent !== undefined) {
      throw new UsageError("--agent is only valid in locks release");
    }
    if (action === "release" && json) {
      throw new UsageError("--json is only valid in locks list");
    }
    if (action === "list" && force) {
      throw new UsageError("--force is only valid in locks release");
    }
    return {
      kind: "locks",
      options: {
        action,
        ...(run === undefined ? {} : { run }),
        ...(agent === undefined ? {} : { agent }),
        force,
        json,
        configPath,
      },
    };
  }

  if (command === "models") {
    let configPath = "astro.config.json";
    let action: "list" | undefined;
    let seeds = false;
    let json = false;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i] as string;
      if (arg === "--config") {
        const value = rest.at(i + 1);
        if (value === undefined || value.startsWith("-")) {
          throw new UsageError("missing value for --config");
        }
        i++;
        configPath = value;
        continue;
      }
      if (arg === "--seeds") {
        seeds = true;
        continue;
      }
      if (arg === "--json") {
        json = true;
        continue;
      }
      if (arg === "list" && action === undefined) {
        action = "list";
        continue;
      }
      throw new UsageError(`unknown option: "${arg}"`);
    }
    if (action !== "list") {
      throw new UsageError("use: models list [--config <path>] [--seeds] [--json]");
    }
    return { kind: "models", options: { action, configPath, seeds, json } };
  }

  if (command === "mcp") {
    return { kind: "mcp", args: rest };
  }

  // Skills (C1b): subcomandos e flags são validados em src/skills/cli.ts.
  if (command === "skills") {
    return { kind: "skills", args: rest };
  }

  if (command === "replay" || command === "resume") {
    const options = parseReplayLike(command, rest);
    return command === "replay" ? { kind: "replay", options } : { kind: "resume", options };
  }

  if (command === "continue") {
    return { kind: "continue", options: parseContinue(rest) };
  }

  if (command === "chat") {
    return { kind: "chat", options: parseInteractive(rest) };
  }

  if (command === "serve") {
    let port = 9090;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i] as string;
      if (arg === "--port") {
        const value = rest.at(i + 1);
        if (value === undefined || value.startsWith("-")) {
          throw new UsageError("missing value for --port");
        }
        i++;
        port = Number(value);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          throw new UsageError(`--port must be an integer 1..65535 (received: ${value})`);
        }
        continue;
      }
      throw new UsageError(`unknown option: "${arg}"`);
    }
    return { kind: "serve", options: { port } };
  }

  if (command === "bench") {
    let configPath = "astro.config.json";
    let models: string | undefined;
    let runs = 1;
    let outDir = "eval";
    let requireFilter = false;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i] as string;
      if (arg === "--require-filter") {
        requireFilter = true;
        continue;
      }
      if (arg === "--config" || arg === "--models" || arg === "--runs" || arg === "--out") {
        const value = rest.at(i + 1);
        if (value === undefined || value.startsWith("-")) {
          throw new UsageError(`missing value for ${arg}`);
        }
        i++;
        if (arg === "--config") configPath = value;
        else if (arg === "--models") models = value;
        else if (arg === "--runs") {
          runs = Number(value);
          if (!Number.isInteger(runs) || runs < 1) {
            throw new UsageError(`--runs must be an integer >= 1 (received: ${value})`);
          }
        } else outDir = value;
        continue;
      }
      throw new UsageError(`unknown option: "${arg}"`);
    }
    return {
      kind: "bench",
      options: { configPath, ...(models === undefined ? {} : { models }), runs, outDir, requireFilter },
    };
  }

  let configPath = "astro.config.json";
  let cwd: string | undefined;
  let task: string | undefined;
  let provider: string | undefined;
  let permissionMode: PermissionMode | undefined;
  const allowlistFlags: AllowlistFlags = { allowCriticalRaw: [], allowSensitiveRaw: [], iUnderstand: false };

  if (command === "eval") {
    let threshold = 0.85;
    let goldenRoot = "eval/golden";
    let reportPath: string | undefined;
    let baselinePath = "eval/baseline.json";
    let writeBaselineFlag = false;

    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i] as string;
      if (arg === "--threshold" || arg === "--golden" || arg === "--report" || arg === "--baseline") {
        const value = rest.at(i + 1);
        if (value === undefined || value.startsWith("-")) {
          throw new UsageError(`missing value for ${arg}`);
        }
        i++;
        if (arg === "--threshold") {
          threshold = Number(value);
          if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
            throw new UsageError(`--threshold must be between 0 and 1 (received: ${value})`);
          }
        } else if (arg === "--golden") {
          goldenRoot = value;
        } else if (arg === "--report") {
          reportPath = value;
        } else {
          baselinePath = value;
        }
        continue;
      }
      if (arg === "--write-baseline") {
        writeBaselineFlag = true;
        continue;
      }
      throw new UsageError(`unknown option: "${arg}"`);
    }
    return {
      kind: "eval",
      options: { threshold, goldenRoot, ...(reportPath === undefined ? {} : { reportPath }), baselinePath, writeBaseline: writeBaselineFlag },
    };
  }

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] as string;

    if (arg === "--config" || arg === "--cwd" || arg === "--provider" || arg === "--permission-mode") {
      const value = rest.at(i + 1);
      if (value === undefined || value.startsWith("-")) {
        throw new UsageError(`missing value for ${arg}`);
      }
      i++;
      if (arg === "--config") {
        configPath = value;
      } else if (arg === "--cwd") {
        cwd = value;
      } else if (arg === "--permission-mode") {
        permissionMode = permissionModeValue(arg, value);
      } else {
        provider = value;
      }
      continue;
    }

    const next = collectAllowlistArg(arg, rest, i, allowlistFlags);
    if (next !== undefined) { i = next; continue; }

    if (arg.startsWith("-")) {
      throw new UsageError(`unknown option: "${arg}"`);
    }

    if (task !== undefined) {
      throw new UsageError(`unexpected argument: "${arg}"`);
    }
    task = arg;
  }

  if (task === undefined) {
    throw new UsageError('missing request; use: run "<request>"');
  }
  checkAllowlistPairing(allowlistFlags);

  return {
    kind: "run",
    options: {
      task,
      configPath,
      ...(cwd === undefined ? {} : { cwd }),
      ...(provider === undefined ? {} : { provider }),
      ...(permissionMode === undefined ? {} : { permissionMode }),
      ...(allowlistFlags.allowCriticalRaw.length > 0 || allowlistFlags.allowSensitiveRaw.length > 0 || allowlistFlags.iUnderstand ? { allowlistFlags } : {}),
    },
  };
}

function formatCost(costUsd: number | null): string {
  return costUsd === null ? "n/d (no curated price)" : `US$ ${costUsd.toFixed(6)}`;
}

/** Uma linha com modelo, tokens, custo e os caminhos de ledger/auditoria. */
function formatSummary(report: RunReport): string {
  const budget = report.budget === undefined
    ? []
    : [`budget ${report.budget.scope} ${formatBudgetEstimate(report.budget.spentUsd)}${report.budget.limitUsd === null ? " (use-as-you-go)" : ` / US$ ${report.budget.limitUsd.toFixed(2)}`}`];
  return [
    report.model,
    `${report.tokensIn} tokens in / ${report.tokensOut} out`,
    `cost ${formatCost(report.costUsd)}`,
    ...budget,
    `ledger ${report.ledgerPath}`,
    `audit ${report.auditPath}`,
  ].join(" · ");
}

/** Resumo legível do eval no stdout. */
function formatEval(report: EvalReport): string {
  const lines = [
    `eval: ${report.passed}/${report.total} passed · pass rate ${(report.passRate * 100).toFixed(1)}%`,
  ];
  if (report.regressions.length > 0) {
    lines.push(`regressions vs baseline: ${report.regressions.join(", ")}`);
  }
  for (const c of report.cases.filter((r) => !r.passed)) {
    lines.push(`  ✗ ${c.case}: ${c.diffSummary.join("; ")}`);
  }
  return lines.join("\n");
}

async function main(argv: string[]): Promise<number> {
  // `--no-global-config` vale para qualquer comando: sai do argv e vira o env.
  // A flag nunca é o valor de outra opção: todo parser recusa valor que começa
  // com "-" (`falta o valor de --task`), então ela é sempre uma flag.
  if (argv.includes("--no-global-config")) process.env.ASTRO_NO_GLOBAL_CONFIG = "1";
  let parsed: ParsedCommand;
  try {
    parsed = parseArgs(argv.filter((arg) => arg !== "--no-global-config"));
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(`error: ${error.message}\n`);
    console.error(USAGE);
    return 1;
  }

  // Allowlists SÓ de flag de CLI (ADR-0027 slice 5a), fail-closed antes do run.
  let allowlists: CliAllowlists | undefined;
  if (parsed.kind === "run" || parsed.kind === "chat" || parsed.kind === "tui") {
    const flags = parsed.options.allowlistFlags;
    if (flags !== undefined) {
      const base = parsed.options.cwd ?? process.cwd();
      try {
        allowlists = validateAllowlistFlags(flags, base);
      } catch (error) {
        if (!(error instanceof AllowlistInvalidError)) throw error;
        console.error(cliErrorLine(error));
        return 1;
      }
      for (const ev of allowlists.events) {
        if (ev.result === "ignored") console.error(`warning: allowlist entry ignored (fail-closed) [${ev.rule}]: ${denyDisplayPath(base, ev.entry)}`);
      }
    }
  }
  const allowlistOpts = allowlists === undefined ? {} : { allowCritical: allowlists.allowCritical, allowSensitive: allowlists.allowSensitive };

  // CLI > config (CLI-01): chat/tui leem o modo do ambiente do processo.
  const modeOption = parsed.kind === "run" || parsed.kind === "chat" || parsed.kind === "tui"
    ? parsed.options.permissionMode
    : undefined;
  if (modeOption !== undefined) process.env.ASTRO_PERMISSION_MODE = modeOption;

  if (parsed.kind === "help") {
    console.log(USAGE);
    return 0;
  }

  if (parsed.kind === "version") {
    console.log(versionLine());
    return 0;
  }

  // #611: `astro setup` reopens the wizard; no TTY asks/writes nothing, `--yes` takes defaults in a terminal.
  if (parsed.kind === "setup") {
    const o = parsed.options;
    const channel = process.stdin.isTTY === true && process.stdout.isTTY === true ? ttySetupIO() : undefined;
    try {
      const outcome = await runSetup(resolve(o.configPath), {
        allowMissing: !o.configExplicit,
        ...(channel === undefined ? {} : { io: channel.io, acceptDefaults: o.yes }),
      });
      if (outcome.notice !== undefined) console.error(`warning: ${outcome.notice}`);
      if (outcome.flow === "skip") {
        const reason = o.configExplicit
          ? "--config is explicit and setup never fabricates it"
          : process.env.ASTRO_NO_GLOBAL_CONFIG === "1"
            ? "the global layer is disabled (--no-global-config / ASTRO_NO_GLOBAL_CONFIG=1)"
            : `${o.configPath} already exists`;
        console.log(`nothing created: ${reason}`);
      } else if (outcome.projectCreated || outcome.globalCreated) {
        console.log(`setup: ${outcome.flow} · global ${outcome.globalCreated ? "created" : "kept"} · project ${outcome.projectCreated ? "created" : "kept"}`);
      }
      return 0;
    } catch (error) {
      console.error(cliErrorLine(error));
      return 1;
    } finally {
      channel?.close();
    }
  }

  if (parsed.kind === "doctor") {
    const o = parsed.options;
    // `--fix` só mexe em estado local seguro (ver applyFixes); roda antes dos checks.
    const fixes = o.fix ? applyFixes(process.env) : undefined;
    // Raiz do pacote (`src/..` ou `dist/..`): valida deps e dist da instalação, não do cwd.
    const report = await runDoctor(resolve(import.meta.dir, ".."), {
      online: o.online,
      ...(o.artifactRoot === undefined ? {} : { artifactRoot: o.artifactRoot }),
    });
    if (o.json) {
      console.log(JSON.stringify(doctorJson(report, fixes), null, 2));
    } else {
      if (fixes !== undefined) {
        for (const line of fixes.applied) console.log(`[fix] ${line}`);
        for (const line of fixes.errors) console.error(`[fix] error: ${line}`);
      }
      renderReport(report, (line) => console.log(line));
    }
    return fixes !== undefined && fixes.errors.length > 0 ? 1 : doctorExitCode(report);
  }

  if (parsed.kind === "eval") {
    const o = parsed.options;
    const report = await runEval({
      goldenRoot: resolve(o.goldenRoot),
      mock: true,
      threshold: o.threshold,
      baselinePath: resolve(o.baselinePath),
      ...(o.reportPath === undefined ? {} : { reportPath: resolve(o.reportPath) }),
    });
    console.log(formatEval(report));
    if (o.writeBaseline) {
      writeBaseline(report, resolve(o.baselinePath));
      console.log(`baseline written to ${o.baselinePath}`);
    }
    if (evalFailsThreshold(report, o.threshold)) {
      console.error(`error: pass rate below the threshold ${o.threshold} or regressions detected`);
      return 1;
    }
    return 0;
  }

  if (parsed.kind === "serve") {
    const metrics = new Metrics();
    const handle = startMetricsServer(metrics, parsed.options.port);
    console.log(`Prometheus metrics at ${handle.url}/metrics (Ctrl+C to exit)`);
    // Mantém o processo vivo até interrupção; contadores acumulam de runs
    // neste processo (runTask com a mesma instância de Metrics).
    await new Promise<never>(() => {});
    return 0;
  }

  if (parsed.kind === "bench") {
    const o = parsed.options;
    const config = loadEffectiveConfig(resolve(o.configPath)).config;
    const registry = new Registry(config);
    const all = registry.list();
    const selection = selectBenchModels(all, o.models, { requireFilter: o.requireFilter });
    if (!selection.ok) {
      console.error(`error: ${selection.error}`);
      return 1;
    }
    const report = await runBenchmark({
      models: selection.models,
      runs: o.runs,
      outDir: resolve(o.outDir),
      providerFor: (m) => createProvider(config, m, process.env).provider,
    });
    console.log(formatBenchTable(report));
    console.log(`reports written to ${o.outDir}/bench-${report.date}.{md,json}`);
    return 0;
  }

  if (parsed.kind === "replay") {
    const o = parsed.options;
    const config = loadEffectiveConfig(resolve(o.configPath)).config;
    const base = o.cwd ?? process.cwd();
    const auditPath = resolve(base, config.paths.audit);
    try {
      const result = await replayRun({
        configPath: resolve(o.configPath),
        auditPath,
        runId: o.runId,
        task: o.task,
        ...(o.cwd === undefined ? {} : { cwd: o.cwd }),
        approveSwap: ttyApprover(), onBudgetExceeded: ttyBudgetDecider(),
        trustAsk: ttyTrustAsk(),
        onNoProgress: ttyNoProgressDecider(),
      });
      const fmtCost = (v: number | null): string => (v === null ? "n/d" : `US$ ${v.toFixed(6)}`);
      console.log(`replay of run ${result.runId}`);
      console.log(`  original: ${result.original.steps} steps · ${result.original.tokensIn}/${result.original.tokensOut} tokens · ${fmtCost(result.original.costUsd)}`);
      console.log(`  replay:   ${result.replay.steps} steps · ${result.replay.tokensIn}/${result.replay.tokensOut} tokens · ${fmtCost(result.replay.costUsd)}`);
      console.log(`  response: ${result.replay.final}`);
      console.log(result.identical ? "  ✓ identical to the original" : "  ✗ differs from the original");
      return result.identical ? 0 : 1;
    } catch (error) {
      console.error(cliErrorLine(error));
      return 1;
    }
  }

  if (parsed.kind === "continue") {
    const o = parsed.options;
    const base = o.cwd ?? process.cwd();
    const cancellation = installCancellation();
    try {
      const agent = o.agent ?? resolveContinueAgent(base, o.runId);
      const checkpoint = loadCheckpoint(base, o.runId, agent);
      const report = await runTask({
        configPath: resolve(o.configPath),
        task: continueTask(checkpoint, o.task),
        cwd: base,
        continuedFrom: { run: o.runId, agent },
        signal: cancellation.signal,
        ...(process.stdin.isTTY === true ? {} : { approveTool: nonInteractiveApprover() }),
        approveSwap: ttyApprover(), onBudgetExceeded: ttyBudgetDecider(),
        trustAsk: ttyTrustAsk(), onNoProgress: ttyNoProgressDecider(),
      });
      console.log(`continued from run ${o.runId} (agent ${agent}) as ${report.runId}`);
      console.log(report.final);
      console.log("");
      console.log(formatSummary(report));
      return 0;
    } catch (error) {
      console.error(cliErrorLine(error));
      return 1;
    } finally {
      cancellation.dispose();
    }
  }

  if (parsed.kind === "resume") {
    const o = parsed.options;
    // Ctrl+C/SIGTERM cancelam o run em vez de matar o processo no meio do append.
    const cancellation = installCancellation();
    try {
      const report = await runTask({
        configPath: resolve(o.configPath),
        task: o.task,
        ...(o.cwd === undefined ? {} : { cwd: o.cwd }),
        resume: o.runId,
        signal: cancellation.signal,
        // Sem TTY não há como perguntar: `ask` nega e para (I-08/I-19).
        ...(process.stdin.isTTY === true ? {} : { approveTool: nonInteractiveApprover() }),
        approveSwap: ttyApprover(), onBudgetExceeded: ttyBudgetDecider(),
        trustAsk: ttyTrustAsk(),
        onNoProgress: ttyNoProgressDecider(),
      });
      console.log(`resumed ${report.resumedFrom ?? "?"} from run ${report.runId}`);
      console.log(report.final);
      console.log("");
      console.log(formatSummary(report));
      return 0;
    } catch (error) {
      console.error(cliErrorLine(error));
      return 1;
    } finally {
      cancellation.dispose();
    }
  }

  if (parsed.kind === "tui") {
    const o = parsed.options;
    const { runTui } = await import("./tui/run");
    return await runTui({
      configPath: resolve(o.configPath),
      cwd: o.cwd ?? process.cwd(),
      ...(o.provider === undefined ? {} : { provider: o.provider }),
      ...(o.artifactRoot === undefined ? {} : { artifactRoot: o.artifactRoot }),
      allowMissingConfig: !o.configExplicit,
      ...allowlistOpts,
    });
  }

  if (parsed.kind === "chat") {
    const o = parsed.options;
    const base = o.cwd ?? process.cwd();
    const interactive = process.stdin.isTTY === true && process.stdout.isTTY === true;
    let io: NodeReplIO | undefined;
    let sessionApi: import("./chat/session-api").SessionApi | undefined;
    let subagentRuntime: SubagentRuntime | undefined;
    try {
      // #479: o portão dos termos roda antes do readline do REPL — dois readlines
      // de terminal no mesmo stdin disputam o mesmo chunk. Recusa sai sem gravar
      // nada; sem TTY (stdin em pipe, CI) segue com um aviso e sem registrar aceite.
      // #599: o consentimento de risco do shell é pedido logo depois dos termos.
      const boot = await bootChat({ ask: ttyTermsAsk(), shellAsk: ttyShellConsentAsk() });
      if (boot.kind === "declined") {
        console.error("terms of use not accepted — exiting without writing anything");
        return 1;
      }
      io = boot.io;
      const configPath = resolve(o.configPath);
      const project = loadProjectConfig(configPath, { env: process.env });
      const manager = new ProfileManager({
        project, projectRefs: projectLayerRefs(configPath), configPath, cwd: base, env: process.env,
        ...(o.provider === undefined ? {} : { provider: o.provider }),
      });
      // Task 10 (#805, spec §7): one subagent runtime per chat process, no
      // globals; the session opens its parent epoch on it and the finally below
      // closes the runtime after the session (ordered epoch -> runtime).
      subagentRuntime = createSubagentProcessRuntime({
        configPath, cwd: base, env: process.env,
        ...(o.provider === undefined ? {} : { provider: o.provider }),
        allowMissingConfig: !o.configExplicit,
      });
      const session = new AgentSession({
        configPath, cwd: base, env: process.env,
        ...(o.provider === undefined ? {} : { provider: o.provider }),
        ...(o.artifactRoot === undefined ? {} : { artifactRoot: o.artifactRoot }),
        allowMissingConfig: !o.configExplicit,
        ...allowlistOpts,
        ...chatApprovers(io, interactive),
        // Sem TTY não há como perguntar: `ask` gera permission.pending e para o turno (I-08/I-19, #262).
        ...(interactive ? {} : { approveTool: nonInteractiveApprover() }),
        subagents: subagentRuntime,
      });
      for (const warning of session.warnings) console.error(`warning: ${warning}`);
      const { openSessionApi } = await import("./chat/session-api");
      sessionApi = openSessionApi(projectDataDir(base), { home: astroHomePath() });
      // Sem TTY o aviso dos termos só faz sentido agora: antes da config carregada
      // ele antecedia um erro de config que não o causava (#591).
      if (boot.kind === "unattended") console.error(`notice: ${TERMS_UNATTENDED_NOTICE}`);
      await runRepl(session, io, { sessionApi, signal: io.signal, style: interactive, cwd: base, manager, interactive });
      return 0;
    } catch (error) {
      console.error(cliErrorLine(error));
      return 1;
    } finally {
      sessionApi?.close();
      io?.close();
      // Task 10 (#805): the REPL already closed the session (epoch) inside
      // `runRepl`; the process runtime closes after it.
      if (subagentRuntime !== undefined) await subagentRuntime.close();
    }
  }

  if (parsed.kind === "cost") {
    const o = parsed.options;
    const config = loadEffectiveConfig(resolve(o.configPath)).config;
    const ledger = new Ledger(resolve(process.cwd(), config.paths.ledger));
    console.log(formatCostByAgent(ledger));
    return 0;
  }

  if (parsed.kind === "handoff") {
    const o = parsed.options;
    try {
      const config = loadEffectiveConfig(resolve(o.configPath)).config;
      const ledger = new Ledger(resolve(process.cwd(), config.paths.ledger));
      console.log(formatHandoffShow(ledger, o.handoffId));
      return 0;
    } catch (error) {
      console.error(cliErrorLine(error));
      return 1;
    }
  }

  if (parsed.kind === "config-migrate") {
    const o = parsed.options;
    try {
      const report = migrateConfigFile(resolve(o.configPath), { apply: o.apply });
      for (const line of report.lines) console.log(line);
      return 0;
    } catch (error) {
      console.error(cliErrorLine(error));
      return 1;
    }
  }

  if (parsed.kind === "config") {
    const o = parsed.options;
    const registrySpec = o.registry ?? process.env.ASTRO_CONFIG_REGISTRY;
    if (registrySpec === undefined || !/^[^/]+\/[^/]+$/.test(registrySpec)) {
      console.error('error: provide the registry with --registry <owner/repo> (or ASTRO_CONFIG_REGISTRY)');
      return 1;
    }
    const token = o.token ?? process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
    if (token === undefined || token.length === 0) {
      console.error("error: provide the token with --token or GH_TOKEN in the environment");
      return 1;
    }
    const [owner, repo] = registrySpec.split("/");
    const registry = new GitHubConfigRegistry({ owner: owner!, repo: repo!, token });

    try {
      if (o.action === "push") {
        const configPath = resolve(o.configPath);
        const raw = JSON.parse(readFileSync(configPath, "utf8")) as unknown;
        validateConfig(raw); // publica só config válida — e sem segredos por construção (D-03)
        const prepared = prepareConfigForPush(raw, registrySpec, o.allowPlugins === true);
        if (!prepared.ok) {
          console.error(`error: ${prepared.error}`);
          return 1;
        }
        const published = await registry.push(o.name, prepared.json);
        console.log(`config published to ${published.path} (${published.created ? "created" : "updated"})`);
        return 0;
      }
      // pull
      const pulled = await registry.pull(o.name);
      const raw = JSON.parse(pulled) as unknown;
      validateConfig(raw); // remota inválida não chega ao disco
      const prepared = preparePulledConfig(raw, registrySpec, o.allowPlugins === true);
      if (prepared.removedPlugins.length > 0) {
        console.warn(`warning: plugins removed from config "${o.name}" (push/pull with --allow-plugins): ${prepared.removedPlugins.join(", ")}`);
      }
      const configPath = resolve(o.configPath);
      // #495: mesma garantia dos demais escritores (tmp + fsync + rename, 0600).
      writeConfigFileAtomic(configPath, prepared.json);
      console.log(`config "${o.name}" validated and written to ${o.configPath}`);
      return 0;
    } catch (error) {
      console.error(cliErrorLine(error));
      return 1;
    }
  }

  if (parsed.kind === "skills") {
    return await runSkillsCommand(parsed.args);
  }

  // MCP (C2f): subcomandos e flags são validados em src/mcp/cli.ts.
  if (parsed.kind === "mcp") {
    return await runMcpCommand(parsed.args);
  }

  if (parsed.kind === "models") {
    const o = parsed.options;
    try {
      const effective = loadEffectiveConfig(resolve(o.configPath));
      const models = buildModelCatalog(effective);
      if (o.json) {
        // Um único payload JSON: com --seeds, as sementes vão no campo `seeds`.
        console.log(JSON.stringify(o.seeds ? { models, seeds: PROVIDER_CATALOG } : { models }, null, 2));
        return 0;
      }
      console.log(formatModelCatalog(models));
      if (o.seeds) {
        console.log("");
        console.log(formatSeedList());
      }
      return 0;
    } catch (error) {
      console.error(cliErrorLine(error));
      return 1;
    }
  }

  if (parsed.kind === "locks") {
    const o = parsed.options;
    try {
      const config = loadEffectiveConfig(resolve(o.configPath)).config;
      const ledger = new Ledger(resolve(process.cwd(), config.paths.ledger));
      if (o.action === "list") {
        const locks = summarizeLocks(ledger);
        console.log(o.json ? JSON.stringify(locks, null, 2) : formatLocksList(locks));
        return 0;
      }
      const run = o.run;
      if (run === undefined) {
        console.error("error: provide the run to release");
        return 1;
      }
      const audit = new Auditor(resolve(process.cwd(), config.paths.audit));
      const result = releaseLocks(ledger, audit, {
        run,
        ...(o.agent === undefined ? {} : { agent: o.agent }),
        force: o.force,
      });
      if (result.released) {
        console.log(result.message);
        return 0;
      }
      console.error(result.message);
      return 1;
    } catch (error) {
      console.error(cliErrorLine(error));
      return 1;
    }
  }

  if (parsed.kind === "agents") {
    try {
      const config = loadEffectiveConfig(resolve(parsed.options.configPath)).config;
      console.log(formatAgentsList(config));
      return 0;
    } catch (error) {
      console.error(cliErrorLine(error));
      return 1;
    }
  }

  if (parsed.kind === "pool") {
    try {
      const config = loadEffectiveConfig(resolve(parsed.options.configPath)).config;
      if (parsed.options.action === "health") {
        const report = await runPoolHealthCheck(config, process.env);
        console.log(JSON.stringify(report, null, 2));
        return report.status === "ok" ? 0 : 1;
      }
      console.log(formatPoolList(config));
      return 0;
    } catch (error) {
      console.error(cliErrorLine(error));
      return 1;
    }
  }

  if (parsed.kind === "health") {
    try {
      const config = loadEffectiveConfig(resolve(parsed.options.configPath)).config;
      const report = await runHealthCheck(config, process.env);
      console.log(JSON.stringify(report, null, 2));
      return report.status === "ok" ? 0 : 1;
    } catch (error) {
      console.error(cliErrorLine(error));
      return 1;
    }
  }

  if (parsed.kind === "providers") {
    const o = parsed.options;
    try {
      if (o.action === "logout") {
        // CR-5: revoke first, delete regardless; the vault comes from ASTRO_HOME.
        // Each revoke carries its own deadline inside the module, so a hung endpoint
        // counts as a failed revoke instead of cancelling the logout.
        const result = await logoutCodex({
          vault: new Vault(vaultPath(process.env)),
          ...(o.name === undefined ? {} : { account: o.name }),
        });
        console.log(formatCodexLogout(result));
        return result.removed.length > 0 || result.revoked > 0 ? 0 : 1;
      }
      if (o.action === "vault-import") {
        const result = importVaultCredential({
          provider: o.name!,
          env: process.env,
          configPath: resolve(o.configPath),
          ...(o.apply === true ? { apply: true } : {}),
          ...(o.allowPlain === true ? { allowPlain: true } : {}),
        });
        console.log(formatVaultImport(result));
        return 0;
      }
      const config = loadEffectiveConfig(resolve(o.configPath)).config;
      if (o.action === "list") {
        console.log(formatProvidersList(config));
        return 0;
      }
      // ASTRO_HOME vem do env: `providers health`/`test` leem `vault:<id>` (ADR-0019).
      const vault = new Vault(vaultPath(process.env));
      if (o.action === "test") {
        const check = await testProvider(config, o.name!, process.env, { vault });
        console.log(JSON.stringify(check, null, 2));
        return check.status === "ok" ? 0 : 1;
      }
      const report = await runHealthCheck(config, process.env, { vault });
      console.log(JSON.stringify(report, null, 2));
      return report.status === "ok" ? 0 : 1;
    } catch (error) {
      console.error(cliErrorLine(error));
      return 1;
    }
  }

  const cancellation = installCancellation();
  try {
    const report = await runTask({
      ...parsed.options,
      ...allowlistOpts,
      signal: cancellation.signal,
      // Sem TTY não há como perguntar: `ask` nega e para (I-08/I-19).
      ...(process.stdin.isTTY === true ? {} : { approveTool: nonInteractiveApprover() }),
      approveSwap: ttyApprover(), onBudgetExceeded: ttyBudgetDecider(),
      trustAsk: ttyTrustAsk(),
      onNoProgress: ttyNoProgressDecider(),
    });
    console.log(report.final);
    console.log("");
    console.log(formatSummary(report));
    return 0;
  } catch (error) {
    console.error(cliErrorLine(error));
    return 1;
  } finally {
    cancellation.dispose();
  }
}

const interactive = isInteractive(process.stdin.isTTY, process.stdout.isTTY);
process.exitCode = await main(defaultArgs(process.argv.slice(2), interactive));