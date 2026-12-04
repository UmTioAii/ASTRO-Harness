/**
 * Edição de knobs pelo `/config` (#558): whitelist fechada de chaves, parse do
 * valor digitado (pt-BR), pré-validação contra a camada global (ADR-0029) e
 * gravação atômica. Nenhuma mensagem ecoa conteúdo do arquivo (I-03).
 */
import { isPermissionMode } from "../permissions";
import { loadGlobalConfig, validateProjectLayer } from "../providers/profiles";
import { HOST_SHELLS, isHostShell } from "../tools/host-shell";
import { CONFIG_SCHEMA_VERSION, ConfigError, isPlainObject, loadConfigRaw, writeConfigFileAtomic } from "./config";

/** Chaves editáveis via `/config` (#558); fora daqui é recusado. */
export const EDITABLE_CONFIG_KEYS = [
  "preset",
  "run.maxTurns",
  "run.maxRoundsPerTurn",
  "budget.scope",
  "budget.limitUsd",
  "budget.warnAt",
  "budget.onExceed",
  "budget.hardCeilingUsd",
  "team.projectBudgetUsd",
  "team.sessionBudgetUsd",
  "team.weekBudgetUsd",
  "permissions.mode",
  "shell.default",
  "tui.verbosity",
  "tui.streamThrottleMs",
] as const;

export type EditableConfigKey = (typeof EDITABLE_CONFIG_KEYS)[number]; export const CONTROL_ENTRY_WARNING = 'preset "control" is active: advanced limits and budgets are visible; use /config preset default to return';

/** Guard de runtime para input externo (whitelist fechada). */
export function isEditableConfigKey(value: unknown): value is EditableConfigKey {
  return typeof value === "string" && (EDITABLE_CONFIG_KEYS as readonly string[]).includes(value);
}

/** Advanced knobs are read-only in Default; switching to Control makes them editable. */
const CONTROL_ONLY_KEYS: ReadonlySet<string> = new Set([
  "run.maxRoundsPerTurn",
  "team.sessionBudgetUsd",
  "team.weekBudgetUsd",
]);

const USD_KEYS: ReadonlySet<string> = new Set([
  "budget.limitUsd",
  "budget.hardCeilingUsd",
  "team.projectBudgetUsd",
  "team.sessionBudgetUsd",
  "team.weekBudgetUsd",
]);

const BUDGET_SCOPES: readonly string[] = ["day", "month", "project", "use-as-you-go"];

/**
 * Faz o parse do valor digitado (string) para o tipo da chave; lança
 * `ConfigError` em pt-BR sem tocar no disco. O resultado ainda passa pelo
 * `validateConfig` na gravação.
 */
export function parseConfigEditValue(key: EditableConfigKey, raw: string): unknown {
  const text = raw.trim();
  if (key === "run.maxTurns" || key === "run.maxRoundsPerTurn") {
    if (text === "unlimited") return text;
    const choices = key === "run.maxTurns" ? [250, 500, 1000] : [100, 200, 500];
    const value = Number(text);
    if (!choices.includes(value)) {
      throw new ConfigError(`invalid value for "${key}": must be ${choices.join(" / ")} / unlimited`);
    }
    return value;
  }
  if (key === "preset") {
    if (text === "default" || text === "control") return text;
    throw new ConfigError(`invalid value for "preset": must be default or control`);
  }
  if (USD_KEYS.has(key)) {
    if (text.toLowerCase() === "null") {
      if (key !== "budget.limitUsd") throw new ConfigError(`invalid value for "${key}": null only applies to "budget.limitUsd" (use-as-you-go)`);
      return null;
    }
    const value = Number(text);
    if (text === "" || !Number.isFinite(value) || value < 0) {
      throw new ConfigError(`invalid value for "${key}": must be a number >= 0`);
    }
    return value;
  }
  if (key === "budget.warnAt") {
    const value = Number(text);
    if (text === "" || !Number.isFinite(value) || value <= 0 || value >= 1) {
      throw new ConfigError(`invalid value for "budget.warnAt": must be a number between 0 and 1 exclusive (e.g. 0.8)`);
    }
    return value;
  }
  if (key === "budget.scope") {
    if (!BUDGET_SCOPES.includes(text)) {
      throw new ConfigError(`invalid value for "budget.scope": must be ${BUDGET_SCOPES.join(", ")}`);
    }
    return text;
  }
  if (key === "budget.onExceed") {
    if (text !== "ask" && text !== "stop") {
      throw new ConfigError(`invalid value for "budget.onExceed": must be ask or stop`);
    }
    return text;
  }
  // permissions.mode
  if (key === "shell.default") {
    if (!isHostShell(text)) {
      throw new ConfigError(`invalid value for "shell.default": must be ${HOST_SHELLS.join(", ")}`);
    }
    return text;
  }
  if (key === "tui.verbosity") {
    if (!["minimal", "standard", "full"].includes(text)) {
      throw new ConfigError(`invalid value for "tui.verbosity": must be minimal, standard or full`);
    }
    return text;
  }
  if (key === "tui.streamThrottleMs") {
    const value = Number(text);
    if (text === "" || !Number.isInteger(value) || value < 0) {
      throw new ConfigError(`invalid value for "tui.streamThrottleMs": must be an integer >= 0`);
    }
    return value;
  }
  if (!isPermissionMode(text)) {
    throw new ConfigError(`invalid value for "permissions.mode": must be bypass, allow-edits or ask`);
  }
  return text;
}

/** Grava `key = value` no objeto aninhado (ex.: "agent.maxSteps" → raw.agent.maxSteps). */
function setNested(raw: Record<string, unknown>, key: string, value: unknown): void {
  const parts = key.split(".");
  let node = raw;
  for (const part of parts.slice(0, -1)) {
    const next = node[part];
    if (next === undefined) node[part] = {};
    else if (!isPlainObject(next)) throw new ConfigError(`invalid config: section "${part}" must be an object for /config edits`);
    node = node[part] as Record<string, unknown>;
  }
  node[parts[parts.length - 1]!] = value;
}

/**
 * Aplica os edits (valores em texto, como digitados) no raw, mutando-o:
 * valida a whitelist, o preset `simple` (knobs control-only ficam read-only) e
 * faz o parse de cada valor. Lança `ConfigError` sem tocar no disco.
 */
export function applyConfigEditsToRaw(
  raw: Record<string, unknown>,
  edits: Partial<Record<EditableConfigKey, string>>,
  inheritedControl = false,
): void {
  const entries = Object.entries(edits) as [string, string][];
  if (entries.length === 0) {
    throw new ConfigError(`no key to edit — editable via /config: ${EDITABLE_CONFIG_KEYS.join(", ")}`);
  }
  for (const [key] of entries) {
    if (!isEditableConfigKey(key)) {
      throw new ConfigError(`key not editable via /config — editable: ${EDITABLE_CONFIG_KEYS.join(", ")}`);
    }
  }
  if (!inheritedControl && raw.preset !== "control" && edits.preset !== "control") {
    for (const [key] of entries) {
      if (CONTROL_ONLY_KEYS.has(key)) {
        throw new ConfigError(
          `"${key}" can only be changed with "preset": "control" — in the Default preset /config is read-only for this knob`,
        );
      }
    }
  }
  for (const [key, rawValue] of entries) {
    setNested(raw, key, parseConfigEditValue(key as EditableConfigKey, rawValue));
  }
  // Editing the redefined key opts into schema 2 without rewriting a newer or invalid version.
  const olderSchema = typeof raw.version === "string" && /^\d+\.\d+\.\d+$/.test(raw.version)
    && raw.version.localeCompare(CONFIG_SCHEMA_VERSION, undefined, { numeric: true }) < 0;
  if (entries.some(([key]) => key === "run.maxTurns") && (raw.version === undefined || olderSchema)) raw.version = CONFIG_SCHEMA_VERSION;
}

/**
 * Grava os knobs no arquivo de config (#558): lê o raw, aplica os edits,
 * pré-valida o merge com a camada global (ADR-0029, igual ao load) e grava de
 * forma atômica (tmp + fsync + rename). Qualquer falha (leitura, parse, chave
 * desconhecida, valor inválido, preset simple, teto global) deixa o arquivo
 * original intacto e não altera o runtime.
 */
export function updateConfigKnobs(
  path: string,
  edits: Partial<Record<EditableConfigKey, string>>,
  opts: { env?: NodeJS.ProcessEnv } = {},
): void {
  const raw = loadConfigRaw(path), env = { ...process.env, ...opts.env };
  const next = JSON.parse(JSON.stringify(raw)) as Record<string, unknown>;
  const global = env.ASTRO_NO_GLOBAL_CONFIG === "1" ? undefined : loadGlobalConfig(env);
  applyConfigEditsToRaw(next, edits, raw.preset === undefined && global?.preset === "control");
  validateProjectLayer(next, env);
  writeConfigFileAtomic(path, `${JSON.stringify(next, null, 2)}\n`);
}
