/**
 * Diagnóstico local do ambiente, sem rede: versões, dependências, artefatos,
 * config, credenciais por NOME e ASTRO_HOME. Nunca imprime valor de segredo (I-03).
 */
import { randomUUID } from "node:crypto";
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, statfsSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { loadConfig, loadConfigRaw, CONFIG_SCHEMA_VERSION, type AstroConfig, type MCPServerConfig } from "./core/config";
import { credentialMissingMessage } from "./credential-ref";
import { loadEffectiveConfig, loadGlobalConfig, NoProviderError } from "./providers/profiles";
import { inventoryReferences, readReferenceSources, type ReadReferenceSourcesOptions, type ReferenceDescriptor } from "./providers/references";
import { PROVIDER_CATALOG, type CatalogEntry } from "./providers/catalog";
import { formatOverrideNotes, overrideNotes, type OverrideNote } from "./models/overrides";
import { readGcMarker, resolveArtifactRoot, validateArtifactRoot } from "./attachments/store";
import type { HealthCheck } from "./health";
import { ARTIFACT_KEY_PATTERN, SHA256_HEX } from "./internal-ids";
import { headerEnvNames } from "./mcp/headers";
import type { McpConnector } from "./mcp/probe";
import { resolveAstroHome } from "./permissions";
import { projectSkillsRoot as projectSkillsRootFor, skillsUserRoot } from "./home-layout";
import { redactSecrets } from "./sanitize-external";
import { isVaultCredentialRef, isVaultRef } from "./secrets";
import { Vault, vaultPath } from "./vault";
import { activeCodexVaultAccounts, lookupCodexVault } from "./providers/codex-vault";
import { readCodexAuth } from "./providers/codex-auth";
import { loadSkillsFromRoot } from "./skills/loader";

export type CheckLevel = "ok" | "warn" | "fail";

export interface Check {
  /** Slug estável do contrato JSON (#61); nunca muda com o texto de exibição. */
  name: string;
  level: CheckLevel;
  label: string;
  detail?: string;
}

export interface DoctorReport {
  checks: Check[];
}

/** Status do contrato `DoctorCheck[]` (#61): `fail` interno aparece como `error`. */
export type DoctorStatus = "ok" | "warn" | "error";

/** Forma estável de `--json` (#61): `name/status/message` + aliases `doctor/v1`. */
export interface DoctorCheck {
  name: string;
  status: DoctorStatus;
  message: string;
  /** @deprecated alias de `status`; `error` aparece como `fail`. */
  level: CheckLevel;
  /** @deprecated alias de `name`. */
  label: string;
  /** @deprecated alias de `message`, omitido quando não há detalhe. */
  detail?: string;
}

/** Converte o check interno (`fail`) no contrato público (`error`). */
export function toDoctorCheck(check: Check): DoctorCheck {
  return {
    name: check.name,
    status: check.level === "fail" ? "error" : check.level,
    message: check.detail ?? "",
    level: check.level,
    label: check.label,
    ...(check.detail === undefined ? {} : { detail: check.detail }),
  };
}

export interface ProviderFact {
  id: string;
  credentialRef?: string;
  kind?: string;
  /** `codex-oauth`: a usable credential exists (vault grant or readable file). */
  credentialsReadable?: boolean;
  /** `codex-oauth`: where the credential lives, or why there is none (ADR-0043). */
  credentialsSource?: "vault" | "file" | "ambiguous" | "unusable" | "unreadable";
  /** `codex-oauth`: the fallback file holds a different account than the grant (CR-7). */
  credentialsDivergence?: boolean;
  /** `codex-oauth`: sanitized finding, already safe to print (I-03). */
  credentialsDetail?: string;
}

/** Active model override facts (#625); absent when nothing changed. */
export interface ModelFact {
  /** `provider/id` of the active model. */
  ref: string;
  /** Overridden facts, effective value next to the catalog value. */
  overrides: OverrideNote[];
}

/** A malformed offer recorded at composition; the offer contributes no card (#638). */
export interface ModelErrorFact {
  /** `provider/id` of the dropped offer. */
  ref: string;
  field: string;
  reason: string;
  /** Layer named by the error: a catalog fact or a provider override. */
  source: "catalog" | "override";
}

/** Seção `mcpServers` já validada pela config; só nomes de env, nunca valores (I-03). */
export interface McpFact {
  servers: number;
  enabled: number;
  missingHeaderEnv: string[];
}

/** Skills carregadas das raízes `project`/`user`; avisos do loader já redigidos. */
export interface SkillsFact {
  project: number;
  user: number;
  warnings: string[];
}

/** Fatos de disco: escrita no cwd (ledger/audit) e espaço livre no volume do estado. */
export interface DiskFact {
  cwd: string;
  writable: boolean;
  freeBytes?: number;
}

/**
 * PL-6: safe reference inventory over the readable project/global/store layers.
 * Descriptors only (`displayRef` already suppressed when unsafe); never credential values (I-03).
 */
export interface ReferenceFacts {
  readonly descriptors: readonly ReferenceDescriptor[];
}

/** Fatos de anexos: config efetiva inválida não tem limites utilizáveis (#523). */
export type AttachmentFacts = {
  root: string;
  realpath?: string;
  exists: boolean;
  invalidReason?: string;
  usageBytes?: number;
  artifacts?: number;
  lastGc?: string;
} & (
  | { configError: string; ttlDays?: undefined; maxBytes?: undefined }
  | { configError?: undefined; ttlDays: number; maxBytes: number }
);

export interface DoctorFacts {
  bunVersion: string;
  nodeVersion: string | undefined;
  engines: { bun?: string; node?: string };
  missingModules: string[];
  artifacts: Array<{ path: string; exists: boolean }>;
  config: {
    path: string;
    present: boolean;
    error?: string;
    /** Erro no merge/validação da config global + projeto. */
    effectiveError?: string;
    providers?: ProviderFact[];
    mcp?: McpFact;
    /** `version` declarado na config (ADR-0028): ausente = legado, aceito com dica. */
    versionDeclared?: boolean;
    /** Camada global (`$ASTRO_HOME/config.json`), validada só como JSON objeto. */
    global?: { path: string; present: boolean; error?: string };
  };
  astroHome: {
    path: string;
    exists: boolean;
    writable: boolean;
    /** Declaração inválida (relativo/`..`): falha fechada. */
    error?: string;
    /** Forma incomum aceita na leitura (link sem destino, destino não-diretório). */
    warning?: string;
    /** Observação informativa (link simbólico resolvido), sem mudar o nível. */
    note?: string;
  };
  attachments: AttachmentFacts;
  /** Overrides over the active model; absent without one or when config is unusable. */
  model?: ModelFact;
  /** Every malformed offer recorded at composition, active or not; absent when none. */
  modelErrors?: ModelErrorFact[];
  skills?: SkillsFact;
  disk?: DiskFact;
  /** PL-6 stale-reference inventory; absent only in hand-built facts. */
  references?: ReferenceFacts;
  env: Record<string, string | undefined>;
}

/** Ações aplicadas por `--fix` e falhas encontradas; nunca inclui valor de segredo. */
export interface FixReport {
  applied: string[];
  errors: string[];
}

export interface DoctorSummary {
  ok: number;
  warn: number;
  fail: number;
}

/** Payload estável de `astro doctor --json`. */
export interface DoctorJson {
  schema: "doctor/v1";
  checks: DoctorCheck[];
  summary: DoctorSummary;
  fixes?: FixReport;
}

const REQUIRED_MODULES = ["ink", "react", "bun"] as const;
const ARTIFACTS = ["dist/cli.js", "dist/launcher.js"] as const;

function parseVersion(value: string): [number, number, number] | undefined {
  const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(value.trim().replace(/^v/, ""));
  if (match === null) return undefined;
  return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)];
}

/** Compara com o mínimo declarado em `engines` (aceita `>=1.4.0` ou `1.4.0`). */
export function satisfiesMinimum(actual: string, range: string): boolean {
  const minimum = range.trim().replace(/^[><=^~]+/, "");
  const a = parseVersion(actual);
  const b = parseVersion(minimum);
  if (a === undefined || b === undefined) return false;
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index]! > b[index]!;
  }
  return true;
}

function versionCheck(
  name: string,
  label: string,
  actual: string | undefined,
  range: string | undefined,
  missingDetail: string,
): Check {
  if (actual === undefined) return { name, level: "fail", label, detail: missingDetail };
  if (range === undefined) return { name, level: "ok", label, detail: actual };
  return satisfiesMinimum(actual, range)
    ? { name, level: "ok", label, detail: `${actual} (minimum ${range})` }
    : { name, level: "fail", label, detail: `${actual} below the minimum ${range}` };
}

function credentialChecks(
  providers: ProviderFact[] | undefined,
  env: Record<string, string | undefined>,
): Check[] {
  if (providers === undefined || providers.length === 0) return [];
  return providers.map((provider) => {
    const name = `credential:${provider.id}`;
    const label = `credential ${provider.id}`;
    if (provider.credentialsReadable !== undefined) {
      const failed =
        provider.credentialsSource === "ambiguous"
        || provider.credentialsSource === "unusable"
        || provider.credentialsSource === "unreadable";
      if (failed || provider.credentialsDivergence === true) {
        return { name, level: "warn", label, detail: provider.credentialsDetail ?? "credential problem" } satisfies Check;
      }
      if (!provider.credentialsReadable) {
        return { name, level: "warn", label, detail: "credentials missing: vault grant absent and file unreadable" } satisfies Check;
      }
      return provider.credentialsSource === "vault"
        ? { name, level: "ok", label, detail: "credential in the ASTRO vault (ADR-0043)" } satisfies Check
        : { name, level: "ok", label, detail: "credentials file readable (fallback)" } satisfies Check;
    }
    if (provider.credentialRef === undefined) return { name, level: "ok", label, detail: "no key" } satisfies Check;
    if (isVaultRef(provider.credentialRef)) {
      return isVaultCredentialRef(provider.credentialRef)
        ? { name, level: "ok", label, detail: "credential in the local vault" } satisfies Check
        : { name, level: "warn", label, detail: "invalid vault reference" } satisfies Check;
    }
    const present = (env[provider.credentialRef] ?? "").length > 0;
    return present
      ? { name, level: "ok", label, detail: `${provider.credentialRef} present` } satisfies Check
      // #510: detail com próximo passo, não só "ausente no ambiente" (nunca o valor, I-03)
      : { name, level: "warn", label, detail: credentialMissingMessage(provider.credentialRef, provider.id) } satisfies Check;
  });
}

function mcpCheck(fact: McpFact | undefined): Check | undefined {
  if (fact === undefined) return undefined;
  const detail = fact.servers === 0
    ? "no server configured"
    : `${fact.servers} server${fact.servers === 1 ? "" : "s"} · ${fact.enabled} enabled`;
  return fact.missingHeaderEnv.length === 0
    ? { name: "mcp", level: "ok", label: "mcp", detail }
    : { name: "mcp", level: "warn", label: "mcp", detail: `${detail} · missing header env: ${fact.missingHeaderEnv.join(", ")}` };
}

function skillsCheck(fact: SkillsFact | undefined): Check | undefined {
  if (fact === undefined) return undefined;
  const total = fact.project + fact.user;
  if (fact.warnings.length > 0) {
    return { name: "skills", level: "warn", label: "skills", detail: fact.warnings.join("; ") };
  }
  if (total === 0) return { name: "skills", level: "ok", label: "skills", detail: "no skill installed (optional)" };
  return {
    name: "skills",
    level: "ok",
    label: "skills",
    detail: `${total} valid (${fact.project} in the project, ${fact.user} of the user)`,
  };
}

function diskCheck(fact: DiskFact | undefined): Check | undefined {
  if (fact === undefined) return undefined;
  if (!fact.writable) {
    return { name: "disk", level: "fail", label: "disk", detail: `${fact.cwd} OS write attribute denied; ledger/audit may not be written` };
  }
  const free = fact.freeBytes === undefined ? "" : ` · ${formatBytes(fact.freeBytes)} free`;
  // `accessSync` vê o atributo do SO, não prova escrita (ACL do Windows pode negar).
  return { name: "disk", level: "ok", label: "disk", detail: `${fact.cwd} OS write attribute present${free} (not proof of writing)` };
}

/** Redação central de label e detalhe: segredo em nome/caminho nunca chega à saída (I-03). */
function sanitizeCheck(check: Check): Check {
  return {
    ...check,
    name: redactSecrets(check.name),
    label: redactSecrets(check.label),
    ...(check.detail === undefined ? {} : { detail: redactSecrets(check.detail) }),
  };
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

function modelCheck(fact: ModelFact): Check {
  return {
    name: "model",
    level: "ok",
    label: "model",
    detail: `${fact.ref}: ${formatOverrideNotes(fact.overrides)}`,
  };
}

/** One `fail` per recorded malformed offer, so a non-active model is not silent (#638). */
function modelErrorCheck(fact: ModelErrorFact): Check {
  const source = fact.source === "catalog" ? "malformed catalog fact" : "malformed provider override";
  return {
    name: `model:${fact.ref}`,
    level: "fail",
    label: `model ${fact.ref}`,
    detail: `${source} at "${fact.field}": ${fact.reason}`,
  };
}

const REFERENCE_DETAIL_LIMIT = 10;

/**
 * PL-6: one stable check for stale references found in the known config/store
 * sources. Executable stale refs are `fail` (public `error`, exit 1); inert ones
 * are `warn` and never change the exit code. Opaque/control values are already
 * suppressed in `displayRef`, so the detail renders `value suppressed` instead.
 */
function referencesCheck(fact: ReferenceFacts): Check {
  const stale = fact.descriptors.filter((descriptor) => descriptor.reason !== undefined);
  if (stale.length === 0) {
    return { name: "provider.references", level: "ok", label: "provider references", detail: "no stale references" };
  }
  const shown = stale.slice(0, REFERENCE_DETAIL_LIMIT).map((descriptor) => {
    const ref = descriptor.displayRef === undefined ? "value suppressed" : `"${descriptor.displayRef}"`;
    return `${descriptor.kind} ${ref} at ${descriptor.source}#${descriptor.pointer}: ${descriptor.reason}`;
  });
  const extra = stale.length > shown.length ? `; +${stale.length - shown.length} more` : "";
  return {
    name: "provider.references",
    level: stale.some((descriptor) => descriptor.executable) ? "fail" : "warn",
    label: "provider references",
    detail: `${shown.join("; ")}${extra}`,
  };
}

/**
 * Every malformed offer recorded at composition (#638), across all providers.
 * Reads the composed catalog, never the network; pure.
 */
export function modelErrorFacts(entries: readonly CatalogEntry[] = PROVIDER_CATALOG): ModelErrorFact[] {
  return entries.flatMap((entry) =>
    (entry.overrideErrors ?? []).map((error) => ({
      ref: `${entry.key}/${error.ref}`,
      field: error.field,
      reason: error.reason,
      source: error.source,
    })),
  );
}

/**
 * Active-model override facts (#625). Reads the composed catalog, never the
 * network: an offer the provider does not seed stays invisible.
 */
export function modelFactFor(
  ref: string,
  entries: readonly CatalogEntry[] = PROVIDER_CATALOG,
): ModelFact | undefined {
  const slash = ref.indexOf("/");
  if (slash <= 0 || slash === ref.length - 1) return undefined;
  const provider = ref.slice(0, slash);
  const id = ref.slice(slash + 1);
  const entry = entries.find((item) => item.key === provider);
  if (entry === undefined) return undefined;
  const card = entry.cards.find((item) => item.id === id);
  const overrides = card === undefined ? [] : overrideNotes(card);
  return overrides.length === 0 ? undefined : { ref, overrides };
}

/** Avalia fatos coletados. Puro: não lê fs, env nem rede. */
export function runChecks(facts: DoctorFacts): DoctorReport {
  const checks: Check[] = [];
  checks.push(versionCheck("bun", "bun", facts.bunVersion, facts.engines.bun, "Bun version unavailable"));
  checks.push(versionCheck("node", "node", facts.nodeVersion, facts.engines.node, "node not found in PATH"));

  checks.push(facts.missingModules.length === 0
    ? { name: "dependencies", level: "ok", label: "dependencies", detail: REQUIRED_MODULES.join(", ") }
    : { name: "dependencies", level: "fail", label: "dependencies", detail: `do not resolve: ${facts.missingModules.join(", ")}; run bun install` });

  const missingArtifacts = facts.artifacts.filter((artifact) => !artifact.exists);
  checks.push(missingArtifacts.length === 0
    ? { name: "dist", level: "ok", label: "dist", detail: facts.artifacts.map((artifact) => artifact.path).join(", ") }
    : { name: "dist", level: "warn", label: "dist", detail: `${missingArtifacts.map((artifact) => artifact.path).join(", ")} missing; run bun run build` });

  if (facts.config.error !== undefined) {
    checks.push({ name: "config", level: "fail", label: "config", detail: redactSecrets(facts.config.error) });
  } else if (facts.config.effectiveError !== undefined) {
    checks.push({ name: "config", level: "fail", label: "config", detail: `invalid effective config: ${redactSecrets(facts.config.effectiveError)}` });
  } else if (!facts.config.present) {
    checks.push({ name: "config", level: "ok", label: "config", detail: `${facts.config.path} missing; the TUI opens the provider setup` });
  } else {
    const count = facts.config.providers?.length ?? 0;
    checks.push({
      name: "config",
      level: "ok",
      label: "config",
      detail: `${facts.config.path} valid (${count} provider${count === 1 ? "" : "s"})`,
    });
    checks.push(...credentialChecks(facts.config.providers, facts.env));
    const mcp = mcpCheck(facts.config.mcp);
    if (mcp !== undefined) checks.push(mcp);
    // ADR-0028: config sem `version` é legado aceito; o doctor sugere declarar.
    if (facts.config.versionDeclared === false) {
      checks.push({
        name: "configSchema",
        level: "warn",
        label: "config schema",
        detail: `no "version"; run astro config migrate --apply to declare ${CONFIG_SCHEMA_VERSION}`,
      });
    }
  }

  const model = facts.model;
  if (model !== undefined) checks.push(modelCheck(model));
  for (const error of facts.modelErrors ?? []) checks.push(modelErrorCheck(error));

  if (facts.references !== undefined) checks.push(referencesCheck(facts.references));

  const globalConfig = facts.config.global;
  if (globalConfig !== undefined && globalConfig.present) {
    checks.push(globalConfig.error === undefined
      ? { name: "configGlobal", level: "ok", label: "global config", detail: `${globalConfig.path} valid` }
      : { name: "configGlobal", level: "fail", label: "global config", detail: globalConfig.error });
  }

  if (facts.astroHome.error !== undefined) {
    checks.push({ name: "astroHome", level: "fail", label: "astro home", detail: facts.astroHome.error });
  } else if (facts.astroHome.warning !== undefined) {
    checks.push({ name: "astroHome", level: "warn", label: "astro home", detail: `${facts.astroHome.path} ${facts.astroHome.warning}` });
  } else if (!facts.astroHome.exists) {
    checks.push({ name: "astroHome", level: "warn", label: "astro home", detail: `${facts.astroHome.path} missing; it will be created on first use` });
  } else if (!facts.astroHome.writable) {
    checks.push({ name: "astroHome", level: "fail", label: "astro home", detail: `${facts.astroHome.path} no write permission` });
  } else {
    const note = facts.astroHome.note === undefined ? "" : ` · ${facts.astroHome.note}`;
    checks.push({ name: "astroHome", level: "ok", label: "astro home", detail: `${facts.astroHome.path} writable${note}` });
  }

  const attachments = facts.attachments;
  if (attachments.configError !== undefined) {
    checks.push({ name: "attachments", level: "fail", label: "attachments", detail: `invalid effective config: ${redactSecrets(attachments.configError)}` });
  } else if (attachments.invalidReason !== undefined) {
    checks.push({ name: "attachments", level: "fail", label: "attachments", detail: redactSecrets(attachments.invalidReason) });
  } else if (!attachments.exists) {
    checks.push({ name: "attachments", level: "warn", label: "attachments", detail: `${attachments.root} missing; created on the first image attachment` });
  } else {
    const count = attachments.artifacts ?? 0;
    checks.push({
      name: "attachments",
      level: "ok",
      label: "attachments",
      detail: `${attachments.realpath ?? attachments.root} · ${count} artifact${count === 1 ? "" : "s"} · `
        + `${formatBytes(attachments.usageBytes ?? 0)}/${formatBytes(attachments.maxBytes)} · `
        + `TTL ${attachments.ttlDays}d · last GC ${attachments.lastGc ?? "never"}`,
    });
  }

  const skills = skillsCheck(facts.skills);
  if (skills !== undefined) checks.push(skills);
  const disk = diskCheck(facts.disk);
  if (disk !== undefined) checks.push(disk);

  // #714: the bypass env gate is gone. A leftover value is flagged as obsolete;
  // only the variable name is reported, never its value (I-03).
  const bypassEnv = facts.env["ASTRO_HOST_SHELL_CONFIRM_BYPASS"];
  if (bypassEnv !== undefined && bypassEnv.length > 0) {
    checks.push({
      name: "env:ASTRO_HOST_SHELL_CONFIRM_BYPASS",
      level: "warn",
      label: "obsolete env var",
      detail: "ASTRO_HOST_SHELL_CONFIRM_BYPASS is obsolete and has no effect: bypass is a free pass with the visible risk warning (#714). Unset it.",
    });
  }

  return { checks: checks.map(sanitizeCheck) };
}

/** Contagem por nível, na ordem estável do payload JSON. */
export function summarize(report: DoctorReport): DoctorSummary {
  const count = (level: CheckLevel): number => report.checks.filter((check) => check.level === level).length;
  return { ok: count("ok"), warn: count("warn"), fail: count("fail") };
}

/** Payload de `--json`; `fixes` só aparece quando `--fix` foi pedido. */
export function doctorJson(report: DoctorReport, fixes?: FixReport): DoctorJson {
  return {
    schema: "doctor/v1",
    checks: report.checks.map(toDoctorCheck),
    summary: summarize(report),
    ...(fixes === undefined ? {} : { fixes }),
  };
}

/** Imprime uma linha por check e o resumo. */
export function renderReport(report: DoctorReport, write: (line: string) => void): void {
  for (const check of report.checks) {
    write(`[${check.level}] ${check.label}${check.detail === undefined ? "" : ` ${check.detail}`}`);
  }
  const count = summarize(report);
  write(`Summary: ${count.ok} ok, ${count.warn} warn, ${count.fail} fail`);
}

export function exitCode(report: DoctorReport): 0 | 1 {
  return report.checks.some((check) => check.level === "fail") ? 1 : 0;
}

/** `$ASTRO_HOME` validado: `path` é o absoluto resolvido; `error` é fail-closed. */
interface AstroHomeValidation {
  path: string;
  error?: string;
}

/**
 * Validação de escrita: `$ASTRO_HOME` só aceita absoluto, sem segmento `..` e
 * sem link no destino final. Qualquer desvio é fail-closed — nenhuma escrita
 * acontece com caminho relativo, que resolveria contra o cwd.
 */
function validateAstroHomeForWrite(env: NodeJS.ProcessEnv): AstroHomeValidation {
  const raw = env.ASTRO_HOME?.trim();
  const declared = raw === undefined || raw === "" ? join(homedir(), ".astro") : raw;
  if (!isAbsolute(declared)) {
    return { path: declared, error: `ASTRO_HOME must be an absolute path: ${declared}` };
  }
  if (declared.split(/[\\/]+/).includes("..")) {
    return { path: declared, error: `ASTRO_HOME cannot contain "..": ${declared}` };
  }
  const resolved = resolve(declared);
  try {
    const stats = lstatSync(resolved);
    if (stats.isSymbolicLink()) {
      return { path: resolved, error: `ASTRO_HOME cannot be a symbolic link: ${resolved}` };
    }
    if (!stats.isDirectory()) {
      return { path: resolved, error: `${resolved} exists and is not a directory` };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      const detail = error instanceof Error ? error.message : String(error);
      return { path: resolved, error: `could not inspect ${resolved}: ${detail}` };
    }
  }
  return { path: resolved };
}

/** Leitura de `$ASTRO_HOME`: aceita link no destino final, como o runtime. */
interface AstroHomeRead {
  path: string;
  error?: string;
  warning?: string;
  note?: string;
}

function realpathOrUndefined(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

/**
 * Resolve `$ASTRO_HOME` para leitura: relativo/`..` continuam fail-closed,
 * mas um link simbólico é resolvido para o alvo real (o runtime aceita link).
 * Link sem destino ou alvo que não é diretório vira warn, nunca fail.
 */
function resolveAstroHomeForRead(env: NodeJS.ProcessEnv): AstroHomeRead {
  const raw = env.ASTRO_HOME?.trim();
  const declared = raw === undefined || raw === "" ? join(homedir(), ".astro") : raw;
  if (!isAbsolute(declared)) {
    return { path: declared, error: `ASTRO_HOME must be an absolute path: ${declared}` };
  }
  if (declared.split(/[\\/]+/).includes("..")) {
    return { path: declared, error: `ASTRO_HOME cannot contain "..": ${declared}` };
  }
  const resolved = resolve(declared);
  let link = false;
  try {
    link = lstatSync(resolved).isSymbolicLink();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      const detail = error instanceof Error ? error.message : String(error);
      return { path: resolved, error: `could not inspect ${resolved}: ${detail}` };
    }
    return { path: resolved };
  }
  if (!link) {
    try {
      if (!statSync(resolved).isDirectory()) return { path: resolved, warning: "is not a directory" };
    } catch {
      return { path: resolved };
    }
    return { path: resolved };
  }
  const target = realpathOrUndefined(resolved);
  if (target === undefined) {
    return { path: resolved, warning: "symbolic link without a target; it will be created on first use" };
  }
  try {
    if (!statSync(target).isDirectory()) return { path: target, warning: "symbolic link does not point to a directory" };
  } catch {
    return { path: target, warning: "symbolic link without a target" };
  }
  return { path: target, note: "symbolic link" };
}

/**
 * `--fix`: só estado local seguro e idempotente. Cria `$ASTRO_HOME` (0700)
 * quando ausente; nunca cria a raiz de artefatos, o `.astro` do projeto nem
 * toca em credenciais. Erros saem redigidos e sem derrubar o processo.
 */
export function applyFixes(env: NodeJS.ProcessEnv = process.env): FixReport {
  const home = validateAstroHomeForWrite(env);
  if (home.error !== undefined) return { applied: [], errors: [redactSecrets(home.error)] };
  const applied: string[] = [];
  const errors: string[] = [];
  try {
    if (!existsSync(home.path)) {
      mkdirSync(home.path, { recursive: true, mode: 0o700 });
      applied.push(redactSecrets(`created ${home.path}`));
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    errors.push(redactSecrets(`could not create ${home.path}: ${detail}`));
  }
  return { applied, errors };
}

function readEngines(root: string): { bun?: string; node?: string } {
  try {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      engines?: { bun?: string; node?: string };
    };
    return pkg.engines ?? {};
  } catch {
    return {};
  }
}

function resolvesModule(name: string): boolean {
  try {
    createRequire(import.meta.url).resolve(`${name}/package.json`);
    return true;
  } catch {
    return false;
  }
}

function readNodeVersion(): string | undefined {
  const node = Bun.which("node");
  if (node === null) return undefined;
  try {
    const proc = Bun.spawnSync({ cmd: [node, "--version"], stdout: "pipe", stderr: "ignore" });
    if ((proc.exitCode ?? -1) !== 0) return undefined;
    return proc.stdout.toString().trim().replace(/^v/, "");
  } catch {
    return undefined;
  }
}

/** `~`/`~/x` para o home do usuário; nunca resolve `~outro`. */
function expandHome(input: string): string {
  if (input === "~") return homedir();
  if (input.startsWith("~/") || input.startsWith("~\\")) return join(homedir(), input.slice(2));
  return input;
}

function readableFile(path: string): boolean {
  try {
    const target = expandHome(path);
    accessSync(target, constants.R_OK);
    return statSync(target).isFile();
  } catch {
    return false;
  }
}

/**
 * ADR-0043: the vault grant is the live credential; the CLI file is a read-only
 * fallback. Five states mirror what the provider does - `vault`, `file`,
 * `ambiguous`, `unusable`, `unreadable` - plus `credentialsDivergence` for CR-7,
 * so doctor never reports `ok` for a state where every turn fails. The detail is
 * built without an account id or a token and still passes through the redaction in
 * `sanitizeCheck` (I-03).
 */
function codexCredentialFact(
  env: NodeJS.ProcessEnv,
  credentialsPath: string,
): Pick<ProviderFact, "credentialsReadable" | "credentialsSource" | "credentialsDivergence" | "credentialsDetail"> {
  const path = vaultPath(env);
  try {
    const store = new Vault(path);
    const accounts = activeCodexVaultAccounts(store);
    if (accounts.length > 1) {
      return {
        credentialsReadable: false,
        credentialsSource: "ambiguous",
        credentialsDetail: `more than one active vault grant (${accounts.length}); remove one entry from ${path}`,
      };
    }
    const account = accounts[0];
    if (account !== undefined) {
      if (lookupCodexVault(store, account).kind !== "grant") {
        return {
          credentialsReadable: false,
          credentialsSource: "unusable",
          credentialsDetail: `the vault grant at ${path} cannot be read; log in again`,
        };
      }
      // CR-7: the call path never reads the file while a grant exists, but the
      // diagnostic compares both accounts and reports a divergence.
      const fileAccount = readableFile(credentialsPath) ? codexAuthAccount(credentialsPath) : undefined;
      if (fileAccount !== undefined && fileAccount !== account) {
        return {
          credentialsReadable: true,
          credentialsSource: "vault",
          credentialsDivergence: true,
          credentialsDetail: "the vault grant is active; the fallback file holds a different account and is ignored",
        };
      }
      return { credentialsReadable: true, credentialsSource: "vault" };
    }
  } catch {
    // A corrupt vault is a credential finding, not a config failure: it must not
    // drop the other checks (ADR-0019).
    return {
      credentialsReadable: false,
      credentialsSource: "unreadable",
      credentialsDetail: `vault unreadable at ${path}; repair or remove it`,
    };
  }
  // No grant: the fallback must actually parse, or every turn fails on it.
  if (!readableFile(credentialsPath)) return { credentialsReadable: false };
  return codexAuthAccount(credentialsPath) === undefined
    ? {
        credentialsReadable: false,
        credentialsSource: "unusable",
        credentialsDetail: `the fallback file at ${expandHome(credentialsPath)} cannot be used; log in to Codex again`,
      }
    : { credentialsReadable: true, credentialsSource: "file" };
}

/** Account id of the fallback file, or `undefined` when it cannot be read. */
function codexAuthAccount(credentialsPath: string): string | undefined {
  try {
    return readCodexAuth(expandHome(credentialsPath)).accountId;
  } catch {
    return undefined;
  }
}

/** Só nomes de env referenciados por headers (`env:NOME`); valores nunca entram no fato (I-03). */
function readMcpFact(
  servers: Record<string, MCPServerConfig> | undefined,
  env: NodeJS.ProcessEnv,
): McpFact {
  const list = Object.values(servers ?? {});
  const missing = new Set<string>();
  for (const server of list) {
    if (!server.enabled) continue;
    for (const name of headerEnvNames(server.headers)) {
      if ((env[name] ?? "").length === 0) missing.add(name);
    }
  }
  return {
    servers: list.length,
    enabled: list.filter((server) => server.enabled).length,
    missingHeaderEnv: [...missing].sort(),
  };
}

/** Camada global: só JSON objeto é validado; config parcial é válida por contrato. */
function readGlobalConfig(env: NodeJS.ProcessEnv): DoctorFacts["config"]["global"] {
  const home = resolveAstroHomeForRead(env);
  if (home.error !== undefined) return undefined; // o check de astro home já reporta
  const path = join(home.path, "config.json");
  if (!existsSync(path)) return { path, present: false };
  try {
    loadConfigRaw(path);
    return { path, present: true };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { path, present: true, error: redactSecrets(detail) };
  }
}

/** Config efetiva dos limites de anexos: ausente usa defaults; inválida não tem valor. */
type EffectiveConfigFacts =
  | { status: "ok"; ttlDays: number; maxBytes: number; agentModel: string; error?: undefined }
  | { status: "invalid"; ttlDays?: undefined; maxBytes?: undefined; agentModel?: undefined; error: string };

/**
 * Config efetiva e limites de anexos. A ausência de config é determinada
 * pelas camadas, não pela resolução de provider: o diagnóstico valida a
 * config efetiva com um provider sintético, então uma camada presente e
 * inválida reprova com o motivo redigido em vez de virar default
 * apresentado como valor efetivo (#523).
 */
function readEffectiveConfig(configPath: string, env: NodeJS.ProcessEnv): EffectiveConfigFacts {
  try {
    const effective = loadEffectiveConfig(configPath, {
      env,
      allowMissing: true,
      diagnosticFallbackProvider: true,
    });
    return {
      status: "ok",
      ttlDays: effective.config.attachments.artifactTtlDays,
      maxBytes: effective.config.attachments.artifactMaxBytes,
      agentModel: effective.config.agent.model,
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { status: "invalid", error: redactSecrets(detail) };
  }
}

function readConfig(
  env: NodeJS.ProcessEnv,
  path: string,
  effective: EffectiveConfigFacts,
): DoctorFacts["config"] {
  const global = readGlobalConfig(env);
  const base = {
    path,
    ...(global === undefined ? {} : { global }),
    ...(effective.error === undefined ? {} : { effectiveError: effective.error }),
  };
  if (!existsSync(path)) return { ...base, present: false };
  try {
    const config = loadConfig(path);
    const providers = Object.entries(config.providers).map(([id, provider]) => ({
      id,
      kind: provider.kind,
      ...("credentialRef" in provider && typeof provider.credentialRef === "string"
        ? { credentialRef: provider.credentialRef }
        : {}),
      ...("credentialsPath" in provider && typeof provider.credentialsPath === "string"
        ? codexCredentialFact(env, provider.credentialsPath)
        : {}),
    }));
    return { ...base, present: true, versionDeclared: config.version !== undefined, providers, mcp: readMcpFact(config.mcpServers, env) };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ...base, present: true, error: redactSecrets(detail) };
  }
}

function readAstroHome(env: Record<string, string | undefined>): DoctorFacts["astroHome"] {
  const home = resolveAstroHomeForRead(env);
  const extra = {
    ...(home.warning === undefined ? {} : { warning: home.warning }),
    ...(home.note === undefined ? {} : { note: home.note }),
  };
  if (home.error !== undefined) {
    return { path: home.path, exists: false, writable: false, error: home.error, ...extra };
  }
  if (!existsSync(home.path)) return { path: home.path, exists: false, writable: false, ...extra };
  try {
    accessSync(home.path, constants.W_OK);
    return { path: home.path, exists: true, writable: true, ...extra };
  } catch {
    return { path: home.path, exists: true, writable: false, ...extra };
  }
}

function loadSkillRoot(
  root: string,
  source: "project" | "user",
  warnings: string[],
): ReturnType<typeof loadSkillsFromRoot> {
  try {
    return loadSkillsFromRoot(root, source, (message) => warnings.push(message));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    warnings.push(`${source} root unreadable: ${detail}`);
    return [];
  }
}

/**
 * Skills opcionais: carrega as raízes reais e converte avisos em fato (sem
 * prompt, I-03). A raiz do usuário é a mesma do runtime (`$ASTRO_HOME/skills`),
 * e a do projeto usa a chave do cwd (#468); ambas ficam injetáveis para teste
 * não tocar o home real.
 */
function collectSkillFacts(projectRoot: string, userRoot: string): SkillsFact {
  const warnings: string[] = [];
  const project = loadSkillRoot(projectRoot, "project", warnings);
  const user = loadSkillRoot(userRoot, "user", warnings);
  return { project: project.length, user: user.length, warnings: warnings.slice(0, 5) };
}

function collectDiskFacts(env: NodeJS.ProcessEnv, cwd: string): DiskFact {
  let writable = false;
  try {
    accessSync(cwd, constants.W_OK);
    writable = true;
  } catch {
    // sem escrita: ledger/audit não gravam
  }
  let freeBytes: number | undefined;
  try {
    const home = resolveAstroHomeForRead(env);
    const stats = statfsSync(home.error === undefined && existsSync(home.path) ? home.path : cwd);
    const bytes = Number(stats.bavail) * Number(stats.bsize);
    if (Number.isFinite(bytes) && bytes >= 0) freeBytes = bytes;
  } catch {
    // statfs indisponível na plataforma: check segue só com a permissão
  }
  return { cwd, writable, ...(freeBytes === undefined ? {} : { freeBytes }) };
}

function readArtifactUsage(root: string): { usageBytes: number; artifacts: number } {
  let usageBytes = 0;
  let artifacts = 0;
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !ARTIFACT_KEY_PATTERN.test(entry.name)) continue;
      const dir = join(root, entry.name);
      try {
        for (const name of readdirSync(dir, { withFileTypes: true })) {
          if (!name.isFile() || !SHA256_HEX.test(name.name)) continue;
          usageBytes += statSync(join(dir, name.name)).size;
          artifacts += 1;
        }
      } catch {
        // subdiretório removido durante a leitura: o próximo doctor recalcula
      }
    }
  } catch {
    // raiz removida durante a leitura
  }
  return { usageBytes, artifacts };
}

/** `accessSync` não reflete ACL do Windows nem o bit de execução POSIX; prova escrita/leitura/listagem. */
function writableDirectory(root: string): boolean {
  const probe = join(root, `.doctor-${randomUUID()}.tmp`);
  try {
    // O store cria um subdiretório por chave antes de gravar; no Windows AD e WD são direitos distintos.
    mkdirSync(probe, { mode: 0o700 });
    const file = join(probe, "probe");
    writeFileSync(file, "", { flag: "wx", mode: 0o600 });
    if (!readdirSync(root).some((name) => name.startsWith(".doctor-"))) return false;
    readFileSync(file);
    return true;
  } catch {
    return false;
  } finally {
    try { rmSync(probe, { recursive: true, force: true }); } catch { /* melhor esforço */ }
  }
}

function collectAttachmentFacts(
  env: NodeJS.ProcessEnv,
  effective: EffectiveConfigFacts,
  projectCwd: string,
  checkPrivate?: (path: string) => boolean,
  probeWritable?: (path: string) => boolean,
  artifactRoot?: string,
): DoctorFacts["attachments"] {
  const astroHome = resolveAstroHome(env);
  const root = resolveArtifactRoot({ ...(artifactRoot === undefined ? {} : { flag: artifactRoot }), env, astroHome });
  // Config efetiva inválida: sem limites utilizáveis (nenhum default é exibido).
  const base = effective.status === "invalid"
    ? { root, configError: effective.error }
    : { root, ttlDays: effective.ttlDays, maxBytes: effective.maxBytes };
  try {
    validateArtifactRoot(root, {
      cwd: projectCwd,
      astroHome,
      ...(checkPrivate === undefined ? {} : { checkPrivate }),
    });
    if (!existsSync(root)) return { ...base, exists: false };
    try {
      if (!statSync(root).isDirectory()) {
        return { ...base, exists: true, invalidReason: `artifact root is not a directory: ${root}` };
      }
      accessSync(root, constants.R_OK | constants.W_OK | constants.X_OK);
      if (!(probeWritable ?? writableDirectory)(root)) {
        return { ...base, exists: true, invalidReason: `artifact root is not writable: ${root}` };
      }
    } catch (error) {
      return {
        ...base,
        exists: true,
        invalidReason: redactSecrets(error instanceof Error ? error.message : String(error)),
      };
    }
    const realpath = realpathSync(root);
    const usage = readArtifactUsage(root);
    const marker = readGcMarker(root);
    return { ...base, exists: true, realpath, ...usage, ...(marker === undefined ? {} : { lastGc: marker.at }) };
  } catch (error) {
    return {
      ...base,
      exists: existsSync(root),
      invalidReason: redactSecrets(error instanceof Error ? error.message : String(error)),
    };
  }
}

/**
 * PL-6: synchronous inventory over the known project/global/store sources, via
 * the Task 2 readers. A malformed or unavailable layer keeps its existing error
 * (the `config`/`configGlobal` checks) and never wipes the parseable layers:
 * each retry drops only the layer that failed, so safe stale refs from the
 * remaining readable layers still surface. Never a removal preflight, never a
 * vault/env value reader; only known files are read.
 */
function collectReferenceFacts(configPath: string, env: NodeJS.ProcessEnv): ReferenceFacts {
  const missing = (): string => join(tmpdir(), `astro-doctor-missing-${randomUUID()}`);
  const attempts: readonly ReadReferenceSourcesOptions[] = [
    { configPath, env, allowMissing: true },
    // global layer unreadable: keep project (and its own store semantics)
    { configPath, env, allowMissing: true, noGlobalConfig: true },
    // project layer unreadable: keep global + store
    { configPath: missing(), env, allowMissing: true },
    // everything unreadable: empty inventory; each layer already reports its own error
    { configPath: missing(), env, allowMissing: true, noGlobalConfig: true },
  ];
  for (const options of attempts) {
    try {
      return { descriptors: inventoryReferences(readReferenceSources(options)).descriptors };
    } catch {
      // unreadable layer: try the remaining ones
    }
  }
  return { descriptors: [] };
}

/** Coleta fatos reais do checkout e do ambiente atual (env/checkPrivate injetáveis). */
export function collectFacts(
  root: string,
  options: {
    env?: NodeJS.ProcessEnv;
    checkPrivate?: (path: string) => boolean;
    probeWritable?: (path: string) => boolean;
    /** `--artifact-root`: resolve a raiz efetiva com a mesma precedência do chat/tui (ADR-0026). */
    artifactRoot?: string;
    /** Raiz do projeto para config e skills; default é o cwd do processo. */
    projectCwd?: string;
    /** Config de projeto explícita; default é `<projectCwd>/astro.config.json`. */
    configPath?: string;
    /** Raiz de skills do projeto; default é a do runtime (`$ASTRO_HOME/projects/<chave>/skills`). */
    projectSkillsRoot?: string;
    /** Raiz de skills do usuário; default é a do runtime (`$ASTRO_HOME/skills`). */
    userSkillsRoot?: string;
    /** Composed provider catalog; default is `PROVIDER_CATALOG` (injectable for tests). */
    catalog?: readonly CatalogEntry[];
  } = {},
): DoctorFacts {
  const env = options.env ?? process.env;
  const projectCwd = resolve(options.projectCwd ?? process.cwd());
  const configPath = resolve(projectCwd, options.configPath ?? "astro.config.json");
  // Without an explicit option, the root is the runtime's: a relative
  // `$ASTRO_HOME` resolves against the process cwd, never against the project
  // (#468). The runtime already hands over an absolute path.
  const projectSkillsRoot = options.projectSkillsRoot === undefined
    ? projectSkillsRootFor(projectCwd, env)
    : resolve(projectCwd, options.projectSkillsRoot);
  // A raiz do usuário é global: caminho relativo resolve contra o cwd do processo
  // (mesma base do loader de skills), nunca contra o projeto.
  const userSkillsRoot = resolve(options.userSkillsRoot ?? skillsUserRoot(env));
  // PL-6: read the reference sources before the effective-config load, so a
  // legacy `providers.json` is inventoried at its own file — the effective load
  // migrates it into `config.json` (#459), which would move the reported source.
  const references = collectReferenceFacts(configPath, env);
  const effective = readEffectiveConfig(configPath, env);
  const catalog = options.catalog ?? PROVIDER_CATALOG;
  const model = effective.status === "ok" ? modelFactFor(effective.agentModel, catalog) : undefined;
  const modelErrors = modelErrorFacts(catalog);
  return {
    bunVersion: Bun.version,
    nodeVersion: readNodeVersion(),
    engines: readEngines(root),
    missingModules: REQUIRED_MODULES.filter((name) => !resolvesModule(name)),
    artifacts: ARTIFACTS.map((path) => ({ path, exists: existsSync(join(root, path)) })),
    config: readConfig(env, configPath, effective),
    astroHome: readAstroHome(env),
    attachments: collectAttachmentFacts(env, effective, projectCwd, options.checkPrivate, options.probeWritable, options.artifactRoot),
    ...(model === undefined ? {} : { model }),
    ...(modelErrors.length === 0 ? {} : { modelErrors }),
    skills: collectSkillFacts(projectSkillsRoot, userSkillsRoot),
    disk: collectDiskFacts(env, projectCwd),
    references,
    env,
  };
}

/** Opções do `--online`: `onlineCwd` só vale aqui; offline usa o cwd do processo. */
export interface OnlineOptions {
  onlineCwd?: string;
  /** Teto por verificação (provider e servidor MCP); default é o de cada sonda. */
  timeoutMs?: number;
  fetchLike?: typeof fetch;
  /** Conector MCP injetável; default `MCPClient.connect`. Teste não abre socket. */
  mcpConnect?: McpConnector;
}

function healthCheck(check: HealthCheck): Check {
  return {
    name: check.name,
    level: check.status === "ok" ? "ok" : "fail",
    label: check.name === "vault" ? "vault" : check.name,
    detail: `${redactSecrets(check.detail ?? "ok")}${check.latencyMs === undefined ? "" : ` · ${check.latencyMs}ms`}`,
  };
}

/** Um check por servidor habilitado; falha vira check, nunca exceção (C2). */
async function collectMcpChecks(
  servers: Record<string, MCPServerConfig> | undefined,
  env: Record<string, string | undefined>,
  options: Pick<OnlineOptions, "timeoutMs" | "mcpConnect">,
): Promise<Check[]> {
  const enabled = Object.entries(servers ?? {}).filter(([, server]) => server.enabled);
  if (enabled.length === 0) return [];
  const probeOptions = {
    env,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.mcpConnect === undefined ? {} : { connect: options.mcpConnect }),
  };
  try {
    const { probeMcpServer } = await import("./mcp/probe");
    // `allSettled`: uma sonda problemática não colapsa os checks dos outros.
    const settled = await Promise.allSettled(enabled.map(([name, server]) => probeMcpServer(name, server, probeOptions)));
    const checks: Check[] = [];
    for (const [index, item] of settled.entries()) {
      const name = enabled[index]![0];
      if (item.status === "rejected") {
        const detail = item.reason instanceof Error ? item.reason.message : String(item.reason);
        checks.push({ name: `mcp:${name}`, level: "fail", label: `mcp ${name}`, detail: redactSecrets(`probe failed: ${detail}`) });
      } else if (item.value !== undefined) {
        checks.push({ name: item.value.name, level: item.value.level === "error" ? "fail" : "ok", label: `mcp ${name}`, detail: item.value.message });
      }
    }
    return checks;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    // Slug próprio: `mcp` já é o agregado offline, e `name` tem de ser único.
    return [{ name: "mcp:probe", level: "fail", label: "mcp probe", detail: redactSecrets(`MCP probe failed: ${detail}`) }];
  }
}

const NO_PROVIDER_DETAIL = "no provider configured; nothing to check (no network)";

/** `--online` (F6-6 + C2): health por provider e uma sonda por servidor MCP. */
export async function collectOnlineChecks(
  env: Record<string, string | undefined>,
  options: OnlineOptions = {},
): Promise<Check[]> {
  const configPath = join(options.onlineCwd ?? process.cwd(), "astro.config.json");
  let config: AstroConfig;
  try {
    config = loadEffectiveConfig(configPath, { env, allowMissing: true }).config;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (error instanceof NoProviderError) {
      // Config ausente: sem lista validada de servidores, então a sonda MCP não roda
      // (mesma regra da config inválida). Ver docs/doctor.md.
      return [{ name: "online", level: "ok", label: "online", detail: NO_PROVIDER_DETAIL }];
    }
    // Config inválida: sem sonda MCP, porque não há lista confiável de servidores.
    return [{ name: "online", level: "warn", label: "online", detail: redactSecrets(`invalid config; online health not executed: ${detail}`) }];
  }
  try {
    // Import tardio: offline não carrega o registry nem o caminho de rede.
    const { runHealthCheck } = await import("./health");
    const report = await runHealthCheck(config, env, {
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      ...(options.fetchLike === undefined ? {} : { fetchLike: options.fetchLike }),
    });
    const checks = report.checks.filter((check) => check.name !== "config").map(healthCheck);
    // `degraded` e `down` do health só existem com algum provider fora; ambos
    // viram `fail` no doctor. Logo, o agregado `online` é só `ok` ou `fail`.
    const providerDown = report.checks.some((check) => check.name.startsWith("provider:") && check.status === "down");
    checks.unshift({
      name: "online",
      level: providerDown ? "fail" : "ok",
      label: "online",
      detail: `health F6-6: ${report.status}`,
    });
    checks.push(...await collectMcpChecks(config.mcpServers, env, options));
    return checks.map(sanitizeCheck);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const failed: Check = { name: "online", level: "fail", label: "online", detail: redactSecrets(`online health failed: ${detail}`) };
    return [failed, ...await collectMcpChecks(config.mcpServers, env, options)].map(sanitizeCheck);
  }
}

/** Relatório do CLI: checks offline e, só com `online: true`, health e sonda MCP. */
export async function runDoctor(
  root: string,
  options: { online?: boolean; env?: NodeJS.ProcessEnv; artifactRoot?: string } & OnlineOptions = {},
): Promise<DoctorReport> {
  const report = runChecks(collectFacts(root, {
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.artifactRoot === undefined ? {} : { artifactRoot: options.artifactRoot }),
  }));
  if (options.online !== true) return report;
  report.checks.push(...await collectOnlineChecks(options.env ?? process.env, options));
  return report;
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, "..");
  try {
    const report = runChecks(collectFacts(root));
    renderReport(report, (line) => console.log(line));
    process.exit(exitCode(report));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`[fail] doctor ${redactSecrets(detail)}`);
    process.exit(1);
  }
}
