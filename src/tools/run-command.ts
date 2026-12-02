import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync, type Dirent } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, parse, resolve, relative, isAbsolute, sep } from "node:path";
import { AllowlistInvalidError, createLexicalHardBlockPrefilter, createPathClassifier, type PathClassifier } from "../path-class";
import { PATH_HARD_BLOCKED, denyDisplayPath, pathCandidatesOf, resolveArtifactRoot, resolveAstroHome, setPerCallApproval, type ApprovalDetail, type PermissionMode } from "../permissions";
import { redactSecrets } from "../sanitize-external";
import { isSecretEnvName } from "../secrets";
import { detectHostShells, hostShellArgv, selectHostShell } from "./host-shell";
import { realpathPreservingDots, isWithin } from "./paths";
import { evaluateShellPolicy, approvalPattern, scanShellCommand, shellCommandHash, EXTERNAL_DIRECTORY, type ShellExternalDirectory, type ShellPolicyResult, type ShellRule } from "./shell-policy";
import { approvalSaveProblem, persistShellApproval } from "./shell-approvals";
import { ToolError, type ApprovalSave, type AuditLike, type Tool, type ToolContext, type ToolDecisionAudit, type ToolPermissionHint, type ToolResult } from "./types";

/** Teto da saída devolvida ao modelo (run_command e run_tests). */
export const MAX_OUTPUT = 10_000;

/**
 * Nomes de variáveis que podem carregar segredos vivem em `secrets.ts`
 * (`isSecretEnvName`) e são compartilhados com o screening de MCP (#496).
 */

function secretKey(name: string): string {
  return process.platform === "win32" ? name.toLowerCase() : name;
}

export function sanitizedEnv(
  source: NodeJS.ProcessEnv,
  secretEnvNames: readonly string[] = [],
): Record<string, string> {
  const exactSecrets = new Set(secretEnvNames.map(secretKey));
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) {
    if (
      value === undefined ||
      exactSecrets.has(secretKey(name)) ||
      isSecretEnvName(name)
    ) continue;
    env[name] = value;
  }
  return env;
}
/** Imagem default do sandbox (ADR-0027); override `ASTRO_DOCKER_IMAGE` (produção: fixar por digest). */
const DEFAULT_DOCKER_IMAGE = "oven/bun:1.4.2";

export function resolveDockerImage(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.ASTRO_DOCKER_IMAGE?.trim();
  return override === undefined || override === "" ? DEFAULT_DOCKER_IMAGE : override;
}

function failure(message: string): ToolResult {
  return { output: redactSecrets(message), isError: true };
}

function commandInput(input: unknown): string {
  if (typeof input !== "object" || input === null) {
    throw new ToolError("entrada inválida: esperado objeto com { command }");
  }
  const command = (input as { command?: unknown }).command;
  if (typeof command !== "string" || command.trim().length === 0) {
    throw new ToolError("entrada inválida: \"command\" deve ser uma string não vazia");
  }
  return command;
}

function truncate(text: string): string {
  return text.length > MAX_OUTPUT ? text.slice(0, MAX_OUTPUT) : text;
}

/**
 * ADR-0027 (redação): toda saída do comando redige padrões de segredo ANTES
 * de qualquer truncamento — o cap nunca devolve texto cru (I-03).
 */
function redactThenTruncate(text: string): string {
  return truncate(redactSecrets(text));
}

/** Mata o processo e os filhos (taskkill /T no Windows; grupo no POSIX). */
function killProcessTree(proc: { pid: number; kill: () => void }): void {
  if (process.platform === "win32") {
    try {
      Bun.spawnSync(["taskkill", "/pid", String(proc.pid), "/T", "/F"], { stdout: "ignore", stderr: "ignore" });
    } catch {
      try {
        proc.kill();
      } catch {
        // já saiu
      }
    }
    return;
  }
  try {
    process.kill(-proc.pid, "SIGKILL");
  } catch {
    try {
      proc.kill();
    } catch {
      // já saiu
    }
  }
}

// --- Sandbox (F4-6) ---

let sandboxEnabled = false;
/** Estado do #474 (`sandbox: "auto"`): modo e `shell.default`. */
let commandMode: RunCommandMode = "disabled";
let preferredShell: string | undefined;
/** Ordered shell rules and the external-directory decision (#599). */
let shellRules: readonly ShellRule[] = [];
/** Saved `always` approvals, at runtime and in the project layer (#599). */
let shellApprovals: readonly ShellRule[] = [];
/** Project layer written by `always`; absent = the approval covers one call. */
let projectConfigPath: string | undefined;
let shellExternalDirectory: ShellExternalDirectory | undefined;
let dockerProbe: Promise<boolean> | undefined;
/** Shell-risk consent (#599): only an explicit decline disables the shell. */
let shellConsent: ShellConsentState = "unrecorded";

export type ShellConsentState = "accepted" | "declined" | "unrecorded";

/** Stable code of a shell refused because the risk consent was declined. */
export const SHELL_CONSENT_DECLINED = "shell_consent_declined";

/**
 * Records the shell-risk consent decided at boot (#599). A decline disables the
 * host shell for the session; `unrecorded` (no interactive channel) keeps the
 * per-command approval gate exactly as before.
 */
export function setShellConsent(state: ShellConsentState): void {
  shellConsent = state;
}

/**
 * Só aceita engine Linux: no Windows o Docker Desktop pode estar em modo
 * Windows containers, que não roda `alpine` nem suporta `--read-only`.
 */
export function dockerInfoSupportsLinuxContainers(output: string): boolean {
  const [version, osType] = output.trim().split("|");
  return (version?.trim().length ?? 0) > 0 && osType?.trim().toLowerCase() === "linux";
}

/**
 * Verifica se o binário `docker` existe, o daemon responde (`docker info`) e o
 * engine roda containers Linux. Resultado cacheado por processo.
 */
export function detectDockerAvailable(): Promise<boolean> {
  if (dockerProbe === undefined) {
    dockerProbe = (async () => {
      try {
        const proc = Bun.spawn({
          cmd: ["docker", "info", "--format", "{{.ServerVersion}}|{{.OSType}}"],
          stdout: "pipe",
          stderr: "pipe",
          env: minimalHostEnv(),
        });
        const timer = setTimeout(() => proc.kill(), 5_000);
        try {
          const code = await proc.exited;
          if (code !== 0) return false;
          return dockerInfoSupportsLinuxContainers(await new Response(proc.stdout).text());
        } finally {
          clearTimeout(timer);
        }
      } catch {
        return false;
      }
    })();
  }
  return dockerProbe;
}

/** Env mínimo para spawnar o docker CLI: sem credenciais do host. */
function minimalHostEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  if (process.env.PATH !== undefined) env.PATH = process.env.PATH;
  if (process.env.SYSTEMROOT !== undefined) env.SYSTEMROOT = process.env.SYSTEMROOT;
  return env;
}

/** Configura o modo sandbox de run_command (chamado pelo app ao carregar a config). */
export function configureRunCommand(opts: {
  sandbox?: boolean;
  /** Modo resolvido (#474); `sandbox` continua aceito para compatibilidade dos chamadores. */
  mode?: RunCommandMode;
  /** `shell.default` da config (#474); ausente = ordem da plataforma. */
  shellDefault?: string;
  /** Regras de prefixo ordenadas (#599); ausente = só a matriz de permissão. */
  rules?: readonly ShellRule[];
  /** Aprovações salvas por `always` (#599); nunca vencem um `deny`. */
  approvals?: readonly ShellRule[];
  /** Camada de projeto gravada por `always` (#599); ausente = só esta chamada. */
  configPath?: string;
  /** Decisão quando o comando sai do projeto (#599); ausente = `ask`. */
  externalDirectory?: ShellExternalDirectory;
}): void {
  commandMode = opts.mode ?? (opts.sandbox === false ? "disabled" : opts.sandbox === true ? "docker" : "host");
  preferredShell = opts.shellDefault;
  shellRules = opts.rules ?? [];
  shellApprovals = opts.approvals ?? [];
  projectConfigPath = opts.configPath;
  shellExternalDirectory = opts.externalDirectory;
  // `sandbox: true` mantém o caminho Docker byte a byte; `isRunCommandSandboxEnabled`
  // segue significando "Docker", como antes.
  sandboxEnabled = commandMode === "docker";
  // #474/#599: no host o shell exige aprovação por chamada (nunca grant de sessão).
  setPerCallApproval("shell", commandMode !== "docker");
}

/** Estado atual do sandbox do run_command (diagnóstico e testes). */
export function isRunCommandSandboxEnabled(): boolean {
  return sandboxEnabled;
}

/** Modo efetivo do `run_command` (#474, #599): host (default), Docker ou desligado. */
export type RunCommandMode = "host" | "docker" | "disabled";

/**
 * Resolve `tools.run_command.sandbox` (#474, #599): ausente e `"auto"` rodam no
 * host com aprovação por comando (default do alpha.5); `true`/`"docker"` exigem
 * o container; `false` desliga o shell (I-19).
 */
export function resolveRunCommandMode(configured: boolean | "auto" | "docker" | undefined): RunCommandMode {
  if (configured === false) return "disabled";
  if (configured === true || configured === "docker") return "docker";
  return "host";
}

/**
 * Shell ligado salvo opt-out explícito (`sandbox: false`, I-19). O default é
 * host com aprovação por comando (#599); `true`/`"docker"` exige Docker.
 */
export function resolveSandboxSetting(configured: boolean | "auto" | "docker" | undefined): boolean {
  // `"auto"` conta como shell ligado; só `false` desliga.
  return configured !== false;
}

/** Aviso de boot/banner (ADR-0027): `sandbox:false` desliga o shell, sem afetar file tools. */
export const SANDBOX_DISABLED_WARNING =
  "run_command desligado (sandbox:false): shell não executa; file tools mantêm hard-block e redação";

/** Erro tipado da recusa de shell sem sandbox (ADR-0027): não ecoa o comando (I-03). */
export class SandboxRequiredForShellError extends Error {
  readonly code = "sandbox_required_for_shell";
  constructor(readonly mode = "sandbox:false", readonly tool = "run_command") {
    super(`sandbox_required_for_shell: ${tool} não executa no host (modo ${mode}); ative tools.run_command.sandbox com Docker`);
    this.name = "SandboxRequiredForShellError";
  }
}

/** Texto do aviso de boot quando o sandbox está desligado. */
export function sandboxWarning(enabled: boolean): string | undefined {
  return enabled ? undefined : SANDBOX_DISABLED_WARNING;
}

/** Teto de entradas da varredura de máscaras (ADR-0027); excedido = recusa fail-closed. */
const MASK_MAX_ENTRIES = 200_000;

/** Contexto mínimo para montar o argv do sandbox (subconjunto de `ToolContext`). */
export interface DockerSandboxContext {
  cwd: string;
  env?: Record<string, string | undefined>;
  protectedPaths?: readonly string[];
  /** `allow-critical` da CLI (slice 5a): path liberado não vira máscara. */
  allowCritical?: readonly string[];
}

interface MaskTarget {
  /** Caminho no host (== caminho no container, o cwd é bindado 1:1) a mascarar. */
  target: string;
  isDirectory: boolean;
}

/** Fail-closed (ADR-0027): erro do classificador vira hard-block (mascara o que não inspecionou). */
function classifyForMask(classify: PathClassifier, realPath: string): boolean {
  try {
    return classify(realPath) === "hard-block";
  } catch {
    return true; // fail-closed
  }
}

/** `stat` do alvo; fail-closed: erro que não seja "não existe" vira máscara de diretório. */
function maskTargetOf(path: string): MaskTarget | null {
  try {
    return { target: path, isDirectory: statSync(path).isDirectory() };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null; // não existe: nada a encobrir
    return { target: path, isDirectory: true };
  }
}

/**
 * Alvos de máscara (ADR-0027): `<cwd>/.git` sempre, o artifactRoot pelo
 * realpath e todo hard-block existente no cwd. Varredura recursiva sem descer
 * em symlink nem em diretório já mascarado; teto/readdir falho = recusa fail-closed.
 */
function collectMaskTargets(ctx: DockerSandboxContext, env: NodeJS.ProcessEnv): MaskTarget[] {
  const cwd = resolve(ctx.cwd);
  const astroHome = resolveAstroHome(env);
  const artifactRoot = resolveArtifactRoot(env);
  // Classificador e prefiltro montados UMA vez; só symlink/candidato léxico vai ao classify.
  const classify = createPathClassifier({
    cwd,
    astroHome,
    artifactRoot,
    protectedPaths: ctx.protectedPaths,
    allowCritical: ctx.allowCritical ?? [],
  });
  const isCandidate = createLexicalHardBlockPrefilter({ cwd, astroHome, protectedPaths: ctx.protectedPaths });
  const targets = new Map<string, MaskTarget>();
  const add = (path: string): void => {
    const target = maskTargetOf(path);
    if (target !== null) targets.set(target.target, target);
  };

  add(join(cwd, ".git"));
  if (artifactRoot !== null) add(realpathPreservingDots(artifactRoot, cwd));

  let entries = 0;
  const pending: string[] = [cwd];
  while (pending.length > 0) {
    const dir = pending.pop() as string;
    let names: Dirent[];
    try {
      names = readdirSync(dir, { withFileTypes: true });
    } catch {
      throw new ToolError("sandbox: falha ao varrer o diretório de trabalho para máscaras de hard-block");
    }
    for (const entry of names) {
      entries += 1;
      if (entries > MASK_MAX_ENTRIES) {
        throw new ToolError(`sandbox: varredura de máscaras excedeu o teto de ${MASK_MAX_ENTRIES} entradas`);
      }
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink() || isCandidate(full)) {
        if (classifyForMask(classify, full)) {
          add(full);
          continue;
        }
      }
      if (!entry.isSymbolicLink() && entry.isDirectory()) {
        pending.push(full);
      }
    }
  }
  return [...targets.values()];
}

/** Raízes temporárias das máscaras, por argv; removidas por `releaseDockerArgv`. */
const maskRoots = new WeakMap<string[], string>();

/** Remove as fontes temporárias de máscara criadas por `dockerArgv` (idempotente, best-effort). */
export function releaseDockerArgv(argv: readonly string[]): void {
  const root = maskRoots.get(argv as string[]);
  if (root === undefined) return;
  maskRoots.delete(argv as string[]);
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best-effort */ }
}

/** Fontes vazias das máscaras em `os.tmpdir()`, montadas `:ro` no mesmo caminho no container. */
function maskMounts(ctx: DockerSandboxContext, env: NodeJS.ProcessEnv): { mounts: string[]; maskRoot?: string } {
  const targets = collectMaskTargets(ctx, env);
  if (targets.length === 0) return { mounts: [] };
  const maskRoot = mkdtempSync(join(tmpdir(), "astro-sandbox-mask-"));
  try { chmodSync(maskRoot, 0o700); } catch { /* best-effort: 0700 no POSIX, bits ignorados no Windows */ }
  try {
    const mounts: string[] = [];
    let index = 0;
    for (const target of targets) {
      const source = join(maskRoot, `mask-${index++}`);
      if (target.isDirectory) {
        mkdirSync(source, { mode: 0o700 });
      } else {
        writeFileSync(source, "", { mode: 0o600 });
      }
      mounts.push("--volume", `${source}:${target.target}:ro`);
    }
    return { mounts, maskRoot };
  } catch (error) {
    // Falha ao montar o plano não pode deixar lixo em tmpdir (fail-closed).
    try { rmSync(maskRoot, { recursive: true, force: true }); } catch { /* best-effort */ }
    throw error;
  }
}

/**
 * Base do `docker run` isolado (ADR-0027, I-11): rede off, rootfs read-only,
 * `/tmp` tmpfs, cwd rw, git neutralizado e máscaras `:ro` dos hard-blocks.
 * `cmd` é o programa executado no container, item a item (sem shell).
 */
function dockerArgvWith(containerName: string, ctx: DockerSandboxContext, cmd: readonly string[]): string[] {
  const workdir = resolve(ctx.cwd);
  const env = ctx.env ?? process.env;
  const { mounts, maskRoot } = maskMounts(ctx, env);
  const argv = [
    "docker",
    "run",
    "--rm",
    "--name",
    containerName,
    "--network",
    "none",
    "--read-only",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,size=64m",
    "--env",
    "GIT_DIR=/dev/null",
    "--env",
    "GIT_CONFIG_NOSYSTEM=1",
    "--env",
    "HOME=/tmp",
    "--volume",
    `${workdir}:${workdir}`,
    ...mounts,
    "--workdir",
    workdir,
    resolveDockerImage(env),
    ...cmd,
  ];
  if (maskRoot !== undefined) maskRoots.set(argv, maskRoot);
  return argv;
}

/**
 * Argv do sandbox do `run_command`: o comando do modelo é uma string, então o
 * shell é parte desse contrato (`sh -c`).
 */
export function dockerArgv(containerName: string, ctx: DockerSandboxContext, command: string): string[] {
  return dockerArgvWith(containerName, ctx, ["sh", "-c", command]);
}

/**
 * Argv do sandbox SEM shell (F-15, #538): cada item é um argumento literal do
 * programa — `;`, `|`, `$` e espaço não têm significado. Usado por `run_tests`,
 * cujo argv vem da config (nunca do modelo).
 */
export function dockerArgvNoShell(containerName: string, ctx: DockerSandboxContext, command: readonly string[]): string[] {
  return dockerArgvWith(containerName, ctx, command);
}

/** Executa um comando dentro do container Docker efêmero e libera as máscaras. */
async function runInDocker(command: string, ctx: { cwd: string; signal?: AbortSignal }, timeoutMs: number): Promise<ToolResult> {
  const containerName = `astro-sb-${randomUUID().slice(0, 12)}`;
  const argv = dockerArgv(containerName, ctx, command);
  try {
    return await runDockerProcess(containerName, argv, ctx, timeoutMs);
  } finally {
    releaseDockerArgv(argv);
  }
}

/** Como o processo do container terminou: código, timeout do harness ou cancelamento. */
type DockerExit = { kind: "exit"; code: number } | { kind: "timeout" } | { kind: "cancelled" };

/** Resultado cru do container: saída combinada, ainda sem redação nem cap. */
interface DockerOutcome {
  exit: DockerExit;
  output: string;
}

/** stdout + stderr combinados, com trim nas pontas e sem redação (o caller redige). */
async function combinedOutput(proc: { stdout: ReadableStream<Uint8Array> | number; stderr: ReadableStream<Uint8Array> | number }): Promise<string> {
  const streamText = async (stream: ReadableStream<Uint8Array> | number): Promise<string> =>
    typeof stream === "number" ? "" : new Response(stream).text();
  const [stdout, stderr] = await Promise.all([streamText(proc.stdout), streamText(proc.stderr)]);
  return [stdout.trimEnd(), stderr.trimEnd()].filter((part) => part.length > 0).join("\n");
}

/** Roda o argv já montado e devolve saída crua + como terminou; limpeza é do chamador. */
async function runDockerOutcome(
  containerName: string,
  argv: string[],
  ctx: { cwd: string; signal?: AbortSignal },
  timeoutMs: number,
): Promise<DockerOutcome> {
  const proc = Bun.spawn({
    cmd: argv,
    cwd: ctx.cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: minimalHostEnv(),
    detached: ctx.signal !== undefined && process.platform !== "win32",
  });

  const removeContainer = (): void => {
    try {
      Bun.spawnSync(["docker", "rm", "-f", containerName], {
        stdout: "ignore", stderr: "ignore", env: minimalHostEnv(),
      });
    } catch {
      // best-effort
    }
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = Symbol("timeout");
  const aborted = Symbol("aborted");
  const timeout = new Promise<typeof timedOut>((res) => {
    timer = setTimeout(() => {
      killProcessTree(proc);
      res(timedOut);
    }, timeoutMs);
  });
  let onCancel: (() => void) | undefined;
  const cancellation = new Promise<typeof aborted>((resolve) => {
    if (ctx.signal === undefined) return;
    if (ctx.signal.aborted) {
      killProcessTree(proc);
      resolve(aborted);
      return;
    }
    onCancel = (): void => {
      killProcessTree(proc);
      resolve(aborted);
    };
    ctx.signal.addEventListener("abort", onCancel, { once: true });
  });

  let exited: typeof timedOut | typeof aborted | number;
  try {
    exited = await Promise.race([proc.exited, timeout, cancellation]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onCancel !== undefined) ctx.signal?.removeEventListener("abort", onCancel);
  }

  if (exited === aborted) {
    removeContainer();
    return { exit: { kind: "cancelled" }, output: "" };
  }

  if (exited === timedOut) {
    // docker run morto não para o container: limpeza forçada best-effort
    removeContainer();
    return { exit: { kind: "timeout" }, output: await combinedOutput(proc) };
  }

  return { exit: { kind: "exit", code: exited }, output: await combinedOutput(proc) };
}

/** Formata o resultado do sandbox para o `run_command` (texto + nota de erro). */
async function runDockerProcess(
  containerName: string,
  argv: string[],
  ctx: { cwd: string; signal?: AbortSignal },
  timeoutMs: number,
): Promise<ToolResult> {
  const { exit, output } = await runDockerOutcome(containerName, argv, ctx, timeoutMs);

  if (exit.kind === "cancelled") {
    return { output: "comando cancelado no sandbox", isError: true };
  }

  if (exit.kind === "timeout") {
    const note = `timeout de ${timeoutMs}ms excedido no sandbox; container interrompido`;
    return { output: redactThenTruncate(output.length > 0 ? `${output}\n${note}` : note), isError: true };
  }
  if (exit.code !== 0) {
    const note = `comando terminou com código ${exit.code} (sandbox docker)`;
    return { output: redactThenTruncate(output.length > 0 ? `${output}\n${note}` : note), isError: true };
  }
  return { output: redactThenTruncate(output) };
}

// --- Shell no host (#474/#599: default com aprovação por comando) ---

/**
 * Execution-stage audit of the host shell (#474, #599): a short command hash,
 * the effect and the reason — the command and the output NEVER enter the audit
 * (D-11, I-03; the output already returns redacted to the model).
 */
function auditHostDecision(
  ctx: ToolContext,
  mode: PermissionMode,
  effect: "allow" | "deny",
  tool: "run_command" | "run_tests",
  command: string,
  extra: { reason?: string; shell?: string; origin?: "mode" | "external_directory" } = {},
): void {
  ctx.executor?.audit.append({
    run: ctx.run,
    agent: ctx.agent,
    tipo: "host_shell.decision",
    payload: {
      tool,
      transport: commandMode,
      commandHash: shellCommandHash(command.trim()),
      effect,
      origin: extra.origin ?? "mode",
      stage: "execution",
      permissionMode: mode,
      ...(extra.reason === undefined ? {} : { reason: extra.reason }),
      ...(extra.shell === undefined ? {} : { shell: extra.shell }),
    },
  });
}

/**
 * Gate-stage audit record of a shell decision (#599): the executor appends it for
 * every decision, so `allow`, `ask`/approval, `deny`, `external_directory`,
 * `unparsable` and `degraded` are all traceable with a command hash only.
 */
function shellDecisionAudit(
  command: string | undefined,
  outcome: ToolDecisionAudit,
): { tipo: string; payload: Record<string, unknown> } | undefined {
  if (command === undefined) return undefined;
  return {
    tipo: "host_shell.decision",
    payload: {
      commandHash: shellCommandHash(command.trim()),
      effect: outcome.decision,
      origin: outcome.origin ?? "mode",
      transport: commandMode,
      ...(outcome.grant === undefined ? {} : { grant: outcome.grant }),
      ...(outcome.degraded === true ? { degraded: true } : {}),
      ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
    },
  };
}

/** A declined consent is a policy deny before the matrix: no prompt, no spawn (#599). */
const CONSENT_DECLINED_MESSAGE =
  "shell_consent_declined: the shell-risk consent was declined for this session; " +
  "accept it at the next interactive start";

function consentDenied(): ToolPermissionHint {
  return { decision: "deny", origin: "consent", code: SHELL_CONSENT_DECLINED, message: CONSENT_DECLINED_MESSAGE };
}

function consentRefusal(): ToolResult {
  return failureCode(CONSENT_DECLINED_MESSAGE, SHELL_CONSENT_DECLINED);
}

function failureCode(message: string, code: string): ToolResult {
  return { output: redactSecrets(message), isError: true, code };
}

/**
 * Runs on the host (#474) after: allowlist/ceiling (executor), permission gate
 * with the command in the prompt (executor) and path hard-block tokens (tool
 * hint, #714). Own floor: sanitized env; output redacted before truncation.
 * In `bypass` the gate already decided — being in the mode is the approval, so
 * no prompt and no env var (#714); the risk stays visible in the banner. What is
 * lost compared to Docker is in ADR-0031: host network, host FS, running
 * processes.
 */
interface ProcessOutcome {
  output: string;
  code: number | null;
  timedOut: boolean;
  cancelled: boolean;
}

/** Spawns an argv, enforces the timeout/cancel tree-kill and returns the raw output. */
async function runArgv(argv: string[], ctx: ToolContext, timeoutMs: number): Promise<ProcessOutcome> {
  const env = ctx.env ?? process.env;
  const proc = Bun.spawn({
    cmd: argv,
    cwd: ctx.cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: sanitizedEnv(env, ctx.secretEnvNames ?? []),
    // Always its own group on POSIX: timeout/cancel kills the tree, not just the shell.
    detached: process.platform !== "win32",
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = Symbol("timeout");
  const aborted = Symbol("aborted");
  const timeout = new Promise<typeof timedOut>((resolve) => {
    timer = setTimeout(() => {
      killProcessTree(proc);
      resolve(timedOut);
    }, timeoutMs);
  });
  let onCancel: (() => void) | undefined;
  const cancellation = new Promise<typeof aborted>((resolve) => {
    if (ctx.signal === undefined) return;
    if (ctx.signal.aborted) {
      killProcessTree(proc);
      resolve(aborted);
      return;
    }
    onCancel = (): void => {
      killProcessTree(proc);
      resolve(aborted);
    };
    ctx.signal.addEventListener("abort", onCancel, { once: true });
  });

  let exited: typeof timedOut | typeof aborted | number;
  try {
    exited = await Promise.race([proc.exited, timeout, cancellation]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onCancel !== undefined) ctx.signal?.removeEventListener("abort", onCancel);
  }

  // Cancellation returns before draining the pipes: a surviving grandchild could
  // keep stdout open and the cancelled call would never return (I-19).
  if (exited === aborted) return { output: "", code: null, timedOut: false, cancelled: true };
  const output = await combinedOutput(proc);
  if (exited === timedOut) return { output, code: null, timedOut: true, cancelled: false };
  return { output, code: exited, timedOut: false, cancelled: false };
}

async function runOnHost(
  command: string,
  ctx: ToolContext,
  timeoutMs: number,
): Promise<ToolResult> {
  // Sem executor não houve allowlist/gate: o host só existe atrás do gate (#474).
  // The mode comes from the EXECUTOR that authorized the call, never from global
  // state (#474); in `bypass` the gate is a free pass, so no env confirmation (#714).
  const executorMode = ctx.executor?.permissionMode;
  if (ctx.executor === undefined || executorMode === undefined) {
    return failureCode(
      "host_shell_requires_gate: shell no host só executa via ToolExecutor com modo de permissão resolvido",
      "host_shell_requires_gate",
    );
  }

  const selection = selectHostShell(detectHostShells(), preferredShell);
  if (selection.kind === "error") {
    auditHostDecision(ctx, executorMode, "deny", "run_command", command, { reason: selection.code });
    return failureCode(selection.message, selection.code);
  }
  // Execution stage: the gate already recorded the decision; this records which
  // shell ran it, with the same hash (#599 review).
  auditHostDecision(ctx, executorMode, "allow", "run_command", command, { shell: selection.shell });

  const argv = hostShellArgv(selection.shell, command);
  const outcome = await runArgv(argv, ctx, timeoutMs);

  if (outcome.cancelled) return { output: "comando cancelado no shell do host", isError: true };
  if (outcome.timedOut) {
    const note = `timeout de ${timeoutMs}ms excedido no shell do host; processo interrompido`;
    return { output: redactThenTruncate(outcome.output.length > 0 ? `${outcome.output}\n${note}` : note), isError: true };
  }
  if (outcome.code !== 0) {
    const note = `comando terminou com código ${outcome.code} (shell do host: ${selection.shell})`;
    return { output: redactThenTruncate(outcome.output.length > 0 ? `${outcome.output}\n${note}` : note), isError: true };
  }
  return { output: redactThenTruncate(outcome.output) };
}

/** Non-throwing command extraction for the policy hooks (#599). */
function commandOf(input: unknown): string | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  const command = (input as { command?: unknown }).command;
  return typeof command === "string" && command.trim().length > 0 ? command : undefined;
}
const shellPolicyFor = (command: string, cwd: string): ShellPolicyResult =>
  evaluateShellPolicy(command, cwd, {
    rules: shellRules,
    approvals: shellApprovals,
    externalDirectory: shellExternalDirectory,
  });

/** Path classifier of the call context (ADR-0027); an invalid allowlist entry throws `AllowlistInvalidError`. */
const pathClassifierOf = (ctx: ToolContext): PathClassifier =>
  createPathClassifier({
    cwd: ctx.cwd,
    astroHome: resolveAstroHome(),
    artifactRoot: resolveArtifactRoot(),
    protectedPaths: ctx.protectedPaths ?? [],
    allowCritical: ctx.allowCritical ?? [],
    allowSensitive: ctx.allowSensitive ?? [],
  });

/** Fail-closed: a token that cannot be classified counts as hard-blocked (ADR-0027). */
const isHardBlocked = (classify: PathClassifier, candidate: string): boolean => {
  try {
    return classify(candidate) === "hard-block";
  } catch {
    return true;
  }
};

/**
 * First hard-blocked path token of the command, displayed like the old gate
 * denial (#714). The executor's `hardBlockGate` skips `run_command`; this tool
 * owns its tokens as an ask-with-reason.
 */
function hardBlockedTokenOf(command: string, ctx: ToolContext): string | undefined {
  const candidates = pathCandidatesOf({ name: "run_command", input: { command } });
  if (candidates.length === 0) return undefined;
  const classify = pathClassifierOf(ctx);
  for (const candidate of candidates) {
    if (isHardBlocked(classify, candidate)) return denyDisplayPath(ctx.cwd, candidate);
  }
  return undefined;
}

/**
 * Subcommands of `command` that carry a hard-blocked path token (#714): the
 * part the prompt names for a path-token block and the only prefix `always`
 * may persist for it.
 */
function hardBlockedPartsOf(command: string, ctx: ToolContext): readonly string[] {
  const scan = scanShellCommand(command);
  if (!scan.ok) return [];
  const classify = pathClassifierOf(ctx);
  const blocked: string[] = [];
  for (const part of scan.parts) {
    const candidates = pathCandidatesOf({ name: "run_command", input: { command: part } });
    if (candidates.some((candidate) => isHardBlocked(classify, candidate))) blocked.push(part);
  }
  return blocked;
}

/**
 * The subcommand(s) whose prefix `always` may persist (#650/#714): the part
 * carrying a hard-blocked path token first (the hint reports `path_hard_blocked`
 * before any rule), then the trigger of a blocked rule `deny`, then the
 * uncovered parts. More than one part refuses to save — a prefix for a part the
 * user never saw would grant the wrong command.
 */
function approvalTriggerParts(command: string, policy: ShellPolicyResult, ctx: ToolContext): readonly string[] {
  let blockedParts: readonly string[] = [];
  try {
    blockedParts = hardBlockedPartsOf(command, ctx);
  } catch (error) {
    // An invalid allowlist entry is a final deny, not a prompt: no path trigger.
    if (!(error instanceof AllowlistInvalidError)) throw error;
  }
  if (blockedParts.length > 0) return blockedParts;
  if (policy.blocked === true && policy.origin === "rule" && policy.trigger !== undefined) {
    return [policy.trigger];
  }
  return policy.uncovered ?? [];
}

/** Policy before the permission matrix (#599); `default` keeps the matrix in charge. */
function runCommandPolicyHint(input: unknown, ctx: ToolContext): ToolPermissionHint | undefined {
  if (shellConsent === "declined") return consentDenied();
  const command = commandOf(input);
  if (command === undefined) return undefined;
  // #714: path tokens of the command move here from the executor's
  // hardBlockGate (which skips run_command); a hard-block is an ask that
  // carries its reason, so the prompt shows the full command + the block.
  let blockedPath: string | undefined;
  try {
    blockedPath = hardBlockedTokenOf(command, ctx);
  } catch (error) {
    if (error instanceof AllowlistInvalidError) {
      // Same typed denial the gate produced for a bad allowlist entry (I-03: entry only).
      return {
        decision: "deny",
        code: error.code,
        message: `entrada de allowlist inválida (${error.code}): ${error.entry}`,
      };
    }
    // Fail-closed: a classifier error never lets the command run unreviewed.
    return {
      decision: "ask",
      origin: "path_hard_blocked",
      code: PATH_HARD_BLOCKED,
      message: `the command could not be classified; ask before running (${PATH_HARD_BLOCKED})`,
    };
  }
  if (blockedPath !== undefined) {
    return {
      decision: "ask",
      origin: "path_hard_blocked",
      code: PATH_HARD_BLOCKED,
      message: `the command targets a hard-blocked path (${blockedPath}) (${PATH_HARD_BLOCKED})`,
    };
  }
  const policy = shellPolicyFor(command, ctx.cwd);
  if (policy.origin === "default") return undefined;
  // Dead at HEAD: evaluateShellPolicy no longer returns "deny" (#714); blocks are the ask-with-reason below.
  if (policy.decision === "deny") {
    return {
      decision: "deny",
      origin: policy.origin,
      ...(policy.code === undefined ? {} : { code: policy.code }),
      ...(policy.message === undefined ? {} : { message: policy.message }),
    };
  }
  // A block (#714) is an ask that carries its reason: the executor audits it
  // as `reason` and the prompt shows it.
  if (policy.blocked === true) {
    return {
      decision: "ask",
      origin: policy.origin,
      code: policy.code,
      ...(policy.message === undefined ? {} : { message: policy.message }),
    };
  }
  return { decision: policy.decision, origin: policy.origin };
}

/** Prompt detail: the whole command (never elided, #474), the block reason and the triggering part (#599, #714). */
function runCommandDetail(input: unknown, ctx?: ToolContext): ApprovalDetail | undefined {
  const command = commandOf(input);
  if (command === undefined) return undefined;
  const policy = ctx === undefined ? undefined : shellPolicyFor(command, ctx.cwd);
  // #714: the block reason rides in the detail so the prompt can show it next to the command.
  let reason: string | undefined;
  let blockedParts: readonly string[] = [];
  if (ctx !== undefined) {
    try {
      blockedParts = hardBlockedPartsOf(command, ctx);
      if (blockedParts.length > 0) reason = PATH_HARD_BLOCKED;
    } catch (error) {
      if (!(error instanceof AllowlistInvalidError)) {
        reason = PATH_HARD_BLOCKED; // fail-closed
        blockedParts = [command];
      }
    }
  }
  if (reason === undefined && policy?.blocked === true) reason = policy.code;
  // The triggering part: the hard-blocked one for a path-token block, else the policy trigger.
  const part = blockedParts.length === 1 ? blockedParts[0] : policy?.trigger;
  // #650/#714: name the exact prefix `always` would save, only when
  // `persistShellApproval` would persist it.
  let candidate: string | undefined;
  if (commandMode === "host" && policy !== undefined && ctx !== undefined
    && policy.origin !== "unparsable" && policy.origin !== "external_directory") {
    const parts = blockedParts.length > 0 ? blockedParts : approvalTriggerParts(command, policy, ctx);
    const [first] = parts;
    if (parts.length === 1) candidate = approvalPattern(first);
  }
  const configPath = ctx === undefined || projectConfigPath === undefined
    ? undefined
    : resolve(ctx.cwd, projectConfigPath);
  const saves = candidate !== undefined && approvalSaveProblem(candidate, configPath) === undefined
    ? candidate
    : undefined;
  const value = part !== undefined && part !== command.trim() ? `${command} (part: ${part})` : command;
  return {
    kind: "command",
    value: redactSecrets(value),
    ...(reason === undefined ? {} : { reason }),
    ...(saves === undefined ? {} : { saves }),
  };
}

/** Executa um comando de shell no diretório de trabalho, com timeout do manifesto. */
export const runCommandTool: Tool = {
  manifest: {
    name: "run_command",
    description:
      "Executa um comando de shell no diretório de trabalho e devolve a saída. " +
      "Por padrão roda no host com aprovação por comando; tools.run_command.sandbox: true " +
      "força o container Docker (recomendado para repositório não confiável). " +
      "Com sandbox:false recusa (sandbox_required_for_shell).",
    parameters: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description: "Comando a executar no shell do sistema.",
        },
      },
      required: ["command"],
    },
    risk: "high",
    permission: "execute",
    class: "shell",
    timeoutMs: 30_000,
    retryable: false,
    idempotent: false,
    sideEffects: "process",
  },

  approvalDetail: runCommandDetail,
  permissionHint: runCommandPolicyHint,
  decisionAudit(input, _ctx, outcome) {
    return shellDecisionAudit(commandOf(input), outcome);
  },

  /** `always` (#599/#714): a prefix rule in the project layer; saved approvals are evaluated before the rules and lift a covered deny. */
  rememberApproval(input: unknown, ctx: ToolContext): ApprovalSave {
    if (commandMode !== "host") {
      return { ok: false, reason: "transport (always only saves a prefix rule on the host)" };
    }
    const command = commandOf(input);
    if (command === undefined) return { ok: false, reason: "invalid_input (no command to derive a prefix from)" };
    const policy = shellPolicyFor(command, ctx.cwd);
    // `unparsable` and `external_directory` stay call-scoped: there is no single
    // literal subcommand whose prefix could be saved (#714).
    if (policy.origin === "unparsable" || policy.origin === "external_directory") {
      return { ok: false, reason: `${policy.origin} (always cannot save this decision)` };
    }
    // Save the subcommand that actually triggered the ask (#714): the part
    // carrying a hard-blocked path token, or the trigger of a blocked rule
    // deny — and only when it is the single trigger: a prefix for a part the
    // user never saw would grant the wrong command (#650).
    const parts = approvalTriggerParts(command, policy, ctx);
    if (parts.length !== 1) {
      return {
        ok: false,
        reason: parts.length === 0
          ? "nothing_to_save (no subcommand needs a prefix)"
          : "multiple_parts (always saves one subcommand; approve once and run it again)",
      };
    }
    const [first] = parts;
    const pattern = approvalPattern(first);
    if (pattern === undefined) {
      return {
        ok: false,
        reason: "unsafe_pattern (the command starts with a wildcard or cannot be parsed, so it cannot be saved as a prefix)",
      };
    }
    if (projectConfigPath === undefined) return { ok: false, reason: "no_config (no project config file to write)" };
    const saved = persistShellApproval(resolve(ctx.cwd, projectConfigPath), pattern);
    if (!saved.ok) return saved;
    shellApprovals = [...shellApprovals, { match: pattern, effect: "allow" }];
    return saved;
  },

  async execute(input, ctx): Promise<ToolResult> {
    let command: string;
    try {
      command = commandInput(input);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return failure(message);
    }

    // A declined consent disables the shell for the session (#599), even on a
    // direct call: the gate already refused it with `shell_consent_declined`.
    if (shellConsent === "declined") return consentRefusal();

    // Slice 4b (I-19): `sandbox: false` NÃO executa no host - recusa sem spawnar e sem ecoar o comando.
    if (commandMode === "disabled") {
      const error = new SandboxRequiredForShellError("sandbox:false");
      return { ...failure(error.message), code: error.code };
    }

    // Fail-closed on a direct call without the gate: a blocked command (rule
    // deny, external directory, unparsable — #714) never reaches a transport
    // (I-01/I-11). Behind the executor the decision was already made: prompt in
    // ask/allow-edits, free pass in bypass.
    const policy = shellPolicyFor(command, ctx.cwd);
    if (policy.blocked === true && ctx.executor === undefined) {
      return failureCode(
        policy.message ?? "shell_blocked: the command was refused before execution",
        policy.code ?? "shell_rule_denied",
      );
    }

    // Host is the default (#599): no Docker probe, no container. The gate already
    // ran (allowlist, approval, hard-block) and `runOnHost` re-checks the mode.
    if (commandMode === "host") {
      return runOnHost(command, ctx, runCommandTool.manifest.timeoutMs);
    }

    // Container: a legacy `true`/`"docker"` asks for it explicitly; without Docker
    // the call is refused instead of silently downgrading to the host.
    const docker = await detectDockerAvailable();
    if (!docker) {
      return failureCode(
        "sandbox_required_for_shell: sandbox ativo (tools.run_command.sandbox) mas Docker não está disponível; instale e inicie o Docker",
        "sandbox_required_for_shell",
      );
    }
    try {
      return await runInDocker(command, ctx, runCommandTool.manifest.timeoutMs);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return failure(`erro no sandbox docker: ${message}`);
    }
  },
};

// --- run_tests (F-15, #538) ---

/** Default do teto de execução de `run.tests.timeoutMs` (F-15, #538). */
export const DEFAULT_RUN_TESTS_TIMEOUT_MS = 120_000;

/**
 * Teto de `run.tests.timeoutMs` (1h). Acima disso o valor deixa de ser um teto
 * útil e alguns motores de timer saturam: `setTimeout(3e9)` dispara em ~1ms e
 * todo run falharia por timeout.
 */
export const MAX_RUN_TESTS_TIMEOUT_MS = 3_600_000;

/**
 * Resolve `target` component by component, following symlinks before applying `..`.
 * A path like `link/../x` must resolve the link first (the kernel does that); a
 * whole-string `realpath` may normalize the dots first and hide the escape. Missing
 * components stay literal, so a test name that does not exist is still comparable.
 */
function kernelRealPath(target: string, cwd: string): string {
  const raw = isAbsolute(target) ? target : `${cwd}${sep}${target}`;
  const root = parse(raw).root;
  let current = root;
  for (const part of raw.slice(root.length).split(/[\\/]+/)) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      current = dirname(current);
      continue;
    }
    const next = join(current, part);
    try {
      current = realpathSync.native(next);
    } catch {
      current = next;
    }
  }
  return current;
}

/**
 * The `filter` is the only model-controlled argument of `run_tests`. On the host
 * it must not escape the project: the Docker path only mounts `cwd`. A filter that
 * resolves outside `cwd` (or through `~`) is refused; an existing path inside is
 * classified, so a critical path is hard-blocked exactly as any other tool (I-11).
 */
function filterOutsideProject(filter: string, ctx: ToolContext): ToolResult | undefined {
  if (filter.startsWith("~")) {
    return failureCode(
      "external_directory: run_tests filter cannot leave the project directory",
      "external_directory",
    );
  }
  const resolved = resolve(ctx.cwd, filter);
  const rel = relative(ctx.cwd, resolved);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return failureCode(
      "external_directory: run_tests filter cannot leave the project directory",
      "external_directory",
    );
  }
  // Symlinks and junctions are resolved against the deepest existing ancestor, so a
  // link inside the project that points elsewhere is refused too, including the
  // `link/../x` shape (the kernel follows the link before `..`). Glob segments stay
  // literal, which keeps the static prefix comparable.
  const real = kernelRealPath(filter, ctx.cwd);
  if (!isWithin(kernelRealPath(ctx.cwd, ctx.cwd), real)) {
    return failureCode(
      "external_directory: run_tests filter cannot leave the project directory",
      "external_directory",
    );
  }
  // Classify the literal prefix before the first glob metachar, so `.env*` and
  // `.git/*` cannot sneak past a full-existence check (the Docker path masked them).
  const globAt = filter.search(/[*?[{]/);
  const literal = globAt === -1 ? filter : filter.slice(0, globAt);
  const staticTarget = literal === "" ? ctx.cwd : resolve(ctx.cwd, literal);
  try {
    const classify = createPathClassifier({
      cwd: ctx.cwd,
      astroHome: resolveAstroHome(),
      protectedPaths: ctx.protectedPaths ?? [],
      artifactRoot: resolveArtifactRoot(),
      allowCritical: ctx.allowCritical ?? [],
      allowSensitive: ctx.allowSensitive ?? [],
    });
    if (classify(kernelRealPath(staticTarget, ctx.cwd)) === "hard-block") {
      return failureCode(
        `path_hard_blocked: run_tests filter targets a critical path (${PATH_HARD_BLOCKED})`,
        PATH_HARD_BLOCKED,
      );
    }
  } catch {
    // Nothing to classify; the path does not exist inside the project.
  }
  return undefined;
}

/** Seção `run.tests` (F-15, #538): comando de teste do projeto, sempre argv. */
export interface RunTestsConfig {
  /** Executável + argumentos, um item por argumento: nunca uma string de shell. */
  command: readonly string[];
  /** Teto de execução em ms; default `DEFAULT_RUN_TESTS_TIMEOUT_MS`. */
  timeoutMs?: number;
}

/** Código estável do comando de teste ausente (F-15, #538): não há auto-detecção. */
export const TESTS_NOT_CONFIGURED = "tests_not_configured";
/** Código estável de entrada inválida na tool (D-18). */
export const TESTS_INVALID_INPUT = "invalid_input";
/** Teto do `filter`: é um pattern, nunca uma lista de flags do modelo. */
export const MAX_TEST_FILTER_LENGTH = 200;
/** Folga do timeout da tool sobre o do comando: quem formata o timeout é o sandbox. */
const TOOL_TIMEOUT_GRACE_MS = 5_000;

export interface RunTestsDeps {
  /** Seção `run.tests` da config; ausente = `tests_not_configured`. */
  config?: RunTestsConfig;
  audit: AuditLike;
}

/**
 * Input de `run_tests` (F-15, #538): só `filter`. O comando vem da config, então
 * campo a mais é recusado — o modelo não escolhe binário, argumento nem flag.
 * Caractere de controle é recusado no valor CRU: `trim()` esconderia `\n`/`\0`
 * nas pontas e o item chegaria ao argv do programa.
 */
function testsFilter(input: unknown): string | undefined {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new ToolError("entrada inválida: esperado objeto com { filter? }");
  }
  const raw = input as Record<string, unknown>;
  if (Object.keys(raw).some((key) => key !== "filter")) {
    throw new ToolError('entrada inválida: campo desconhecido (o comando vem de "run.tests.command", nunca do modelo)');
  }
  if (raw.filter === undefined) return undefined;
  if (typeof raw.filter !== "string") throw new ToolError('entrada inválida: "filter" deve ser uma string');
  if (/[\u0000-\u001f\u007f]/.test(raw.filter)) {
    throw new ToolError('entrada inválida: "filter" contém caractere de controle');
  }
  const filter = raw.filter.trim();
  if (filter.length === 0) throw new ToolError('entrada inválida: "filter" não pode ser vazio');
  if (filter.startsWith("-")) {
    throw new ToolError('entrada inválida: "filter" não pode começar com "-" (flag não vem do modelo)');
  }
  if (filter.length > MAX_TEST_FILTER_LENGTH) {
    throw new ToolError(`entrada inválida: "filter" excede ${MAX_TEST_FILTER_LENGTH} caracteres`);
  }
  return filter;
}

/** Resultado estruturado de `run_tests` (JSON compacto devolvido ao modelo). */
export interface RunTestsResult {
  command: readonly string[];
  exitCode: number | null;
  durationMs: number;
  truncated: boolean;
  timedOut?: boolean;
  cancelled?: boolean;
  output: string;
}

/**
 * Redige ANTES de cortar (ADR-0027) e escolhe a ponta: sucesso fica com a
 * cabeça, falha fica com a cauda (onde mora o relatório dos testes).
 */
function capTestsOutput(text: string, keep: "head" | "tail"): { output: string; truncated: boolean } {
  const redacted = redactSecrets(text);
  if (redacted.length <= MAX_OUTPUT) return { output: redacted, truncated: false };
  return {
    output: keep === "head" ? redacted.slice(0, MAX_OUTPUT) : redacted.slice(redacted.length - MAX_OUTPUT),
    truncated: true,
  };
}

/** Tamanho do texto já escapado dentro de um JSON (`\n` e `\u0001` contam mais). */
function jsonEscapedLength(text: string): number {
  return JSON.stringify(text).length - 2;
}

/**
 * Corta o texto por code point até o JSON escapar dentro do orçamento. Caractere
 * de controle escapa para 2–6 caracteres, então um cap em code units deixaria o
 * envelope passar do teto (e cortar a string serializada daria JSON inválido).
 */
function fitEscapedBudget(text: string, keep: "head" | "tail", budget: number): string {
  if (jsonEscapedLength(text) <= budget) return text;
  const points = Array.from(text);
  let fits = 0;
  let fails = points.length;
  while (fits < fails) {
    const middle = Math.ceil((fits + fails) / 2);
    const slice = keep === "head" ? points.slice(0, middle) : points.slice(points.length - middle);
    if (jsonEscapedLength(slice.join("")) <= budget) fits = middle;
    else fails = middle - 1;
  }
  return keep === "head" ? points.slice(0, fits).join("") : points.slice(points.length - fits).join("");
}

/**
 * Serializa o resultado dentro de `MAX_OUTPUT`: o teto vale para o JSON inteiro
 * que o modelo recebe, não só para `output`. Se precisar cortar mais, mantém a
 * mesma ponta do cap (cabeça no sucesso, cauda na falha) e marca `truncated`.
 */
function serializeTestsResult(
  result: RunTestsResult,
  keep: "head" | "tail",
): { json: string; truncated: boolean } {
  const direct = JSON.stringify(result);
  if (direct.length <= MAX_OUTPUT) return { json: direct, truncated: result.truncated };
  const skeleton = JSON.stringify({ ...result, truncated: true, output: "" });
  const budget = Math.max(0, MAX_OUTPUT - skeleton.length);
  const output = fitEscapedBudget(result.output, keep, budget);
  return { json: JSON.stringify({ ...result, truncated: true, output }), truncated: true };
}

/**
 * Tool `run_tests` (F-15, #538): executa o comando de teste DO PROJETO no
 * mesmo caminho do `run_command` — host com aprovação por comando (default) ou
 * Docker explícito —, com a mesma recusa sem shell (I-19). O argv vem de
 * `run.tests.command` e vai item a item, sem shell, sem interpolação e sem flag
 * escolhida pelo modelo. `filter`, quando presente, é um único argumento extra.
 */
export function createRunTestsTool(deps: RunTestsDeps): Tool {
  // Teto duro mesmo se a tool for criada sem passar pelo `validateConfig`.
  const timeoutMs = Math.min(deps.config?.timeoutMs ?? DEFAULT_RUN_TESTS_TIMEOUT_MS, MAX_RUN_TESTS_TIMEOUT_MS);

  /** Comando que o prompt de aprovação mostra: o da config, com o filter se válido. */
  const materialCommand = (input: unknown): ApprovalDetail | undefined => {
    const command = deps.config?.command;
    if (command === undefined || command.length === 0) return undefined;
    let filter: string | undefined;
    // Input inválido não pode derrubar o prompt: o comando da config já informa a decisão.
    try {
      filter = testsFilter(input);
    } catch {
      filter = undefined;
    }
    const argv = filter === undefined ? [...command] : [...command, filter];
    return { kind: "command", value: redactSecrets(argv.join(" ")) };
  };

  return {
    manifest: {
      name: "run_tests",
      description:
        "Executa o comando de teste do projeto (run.tests.command, argv) no mesmo caminho do run_command " +
        "(host com aprovação por comando por padrão, Docker só com sandbox:true/\"docker\"), " +
        "sem shell: `filter` vira um único argumento extra. Sem run.tests.command devolve tests_not_configured.",
      parameters: {
        type: "object",
        properties: {
          filter: {
            type: "string",
            maxLength: MAX_TEST_FILTER_LENGTH,
            description:
              'Pattern passado como um único argumento ao comando (ex.: caminho de um teste). Sem caractere de controle e não pode começar com "-".',
          },
        },
        additionalProperties: false,
      },
      risk: "high",
      permission: "execute",
      class: "shell",
      timeoutMs: timeoutMs + TOOL_TIMEOUT_GRACE_MS,
      retryable: false,
      idempotent: false,
      sideEffects: "process",
    },

    // #578: o comando executado vem da config, não do input — sem isto o prompt
    // pediria aprovação de shell sem mostrar o que roda (cwd é rw no sandbox).
    approvalDetail: materialCommand,

    /** #599: a declined consent refuses before the prompt; the matrix asks otherwise. */
    permissionHint: () => shellConsent === "declined" ? consentDenied() : undefined,

    decisionAudit(input, _ctx, outcome) {
      const command = deps.config?.command;
      if (command === undefined || command.length === 0) return undefined;
      // Input inválido não pode derrubar o audit: o argv da config já identifica a decisão.
      let filter: string | undefined;
      try {
        filter = testsFilter(input);
      } catch {
        filter = undefined;
      }
      return shellDecisionAudit(filter === undefined ? command.join(" ") : [...command, filter].join(" "), outcome);
    },

    async execute(input, ctx: ToolContext): Promise<ToolResult> {
      let filter: string | undefined;
      try {
        filter = testsFilter(input);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { output: redactSecrets(message), isError: true, code: TESTS_INVALID_INPUT };
      }

      const command = deps.config?.command ?? [];
      if (command.length === 0) {
        return {
          output:
            `run_tests: comando de teste do projeto não configurado (${TESTS_NOT_CONFIGURED}); ` +
            'defina "run.tests.command" no astro.config.json como argv, ex.: "run": { "tests": { "command": ["bun", "test"] } }',
          isError: true,
          code: TESTS_NOT_CONFIGURED,
        };
      }

      // A declined consent disables the shell for the session (#599).
      if (shellConsent === "declined") return consentRefusal();

      // `off` disables the shell; `host` runs the configured argv directly, behind the
      // same executor gate/approval as run_command; `docker` keeps the container path.
      if (commandMode === "disabled") {
        const error = new SandboxRequiredForShellError("sandbox:false", "run_tests");
        return { ...failure(error.message), code: error.code };
      }

      const argv = filter === undefined ? [...command] : [...command, filter];
      const startedAt = Date.now();

      if (commandMode === "host") {
        const executorMode = ctx.executor?.permissionMode;
        if (ctx.executor === undefined || executorMode === undefined) {
          return failureCode(
            "host_shell_requires_gate: run_tests no host só executa via ToolExecutor com modo de permissão resolvido",
            "host_shell_requires_gate",
          );
        }
        // #714: in `bypass` the gate is a free pass — no prompt, no env var.
        if (filter !== undefined) {
          const blocked = filterOutsideProject(filter, ctx);
          if (blocked !== undefined) {
            // Containment refused before any spawn: without this event the audit
            // would show an approved command that never ran (#599 review).
            auditHostDecision(ctx, executorMode, "deny", "run_tests", argv.join(" "), {
              reason: blocked.code ?? EXTERNAL_DIRECTORY,
              ...(blocked.code === EXTERNAL_DIRECTORY ? { origin: "external_directory" as const } : {}),
            });
            return blocked;
          }
        }
        // The argv comes from config, never from the model; the filter is one argv item.
        const outcome = await runArgv(argv, ctx, timeoutMs);
        return finishTestsResult(argv, outcome.output, outcome, startedAt, deps, ctx);
      }

      if (!(await detectDockerAvailable())) {
        return failureCode(
          "sandbox_required_for_shell: run_tests com sandbox ativo precisa de Docker; instale e inicie o Docker",
          "sandbox_required_for_shell",
        );
      }

      const containerName = `astro-sb-${randomUUID().slice(0, 12)}`;
      let docker: string[] | undefined;
      let outcome: DockerOutcome;
      try {
        docker = dockerArgvNoShell(containerName, ctx, argv);
        outcome = await runDockerOutcome(containerName, docker, ctx, timeoutMs);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return failure(`erro no sandbox docker: ${message}`);
      } finally {
        if (docker !== undefined) releaseDockerArgv(docker);
      }

      const exit = outcome.exit.kind === "exit"
        ? { code: outcome.exit.code, timedOut: false, cancelled: false }
        : { code: null, timedOut: outcome.exit.kind === "timeout", cancelled: outcome.exit.kind === "cancelled" };
      return finishTestsResult(argv, outcome.output, exit, startedAt, deps, ctx);
    },
  };
}

/** Shared tail for `run_tests`: cap, result, audit. The cap redacts before truncating. */
function finishTestsResult(
  argv: string[],
  rawOutput: string,
  exit: { code: number | null; timedOut: boolean; cancelled: boolean },
  startedAt: number,
  deps: RunTestsDeps,
  ctx: ToolContext,
): ToolResult {
  const durationMs = Date.now() - startedAt;
  const failed = exit.cancelled || exit.timedOut || exit.code !== 0;
  const keep = failed ? "tail" : "head";
  // The cap redacts, then truncates from the failure-aware side.
  const capped = capTestsOutput(rawOutput, keep);
  const result: RunTestsResult = {
    // Same redaction as the audit: the argv comes from config and can carry a secret (I-03).
    command: argv.map((item) => redactSecrets(item)),
    exitCode: exit.code,
    durationMs,
    truncated: capped.truncated,
    ...(exit.timedOut ? { timedOut: true } : {}),
    ...(exit.cancelled ? { cancelled: true } : {}),
    output: capped.output,
  };
  const serialized = serializeTestsResult(result, keep);

  // Audit only the hash and the code: the argv carries the model filter, so it is
  // never persisted (D-11, I-03; #599 review). Test output never goes to the log either.
  deps.audit.append({
    run: ctx.run,
    agent: ctx.agent,
    tipo: "tests.result",
    payload: {
      commandHash: shellCommandHash(argv.join(" ")),
      exitCode: exit.code,
      durationMs,
      truncated: serialized.truncated,
      isError: failed,
    },
  });

  return failed ? { output: serialized.json, isError: true } : { output: serialized.json };
}
