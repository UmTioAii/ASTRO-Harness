/**
 * Read-only subagent catalog and immutable parent execution snapshots (#716).
 * Pure scope narrowing only: no registration, provider construction or global
 * shell configuration. Actual revalidation/admission belongs to Task 7.
 */
import { resolve as resolvePath } from "node:path";
import type { AgentEntry } from "../core/registry";
import type { RunLimit } from "../core/config";
import { isAgentPermission, isPermissionMode, type PermissionMode } from "../permissions";
import { validateManifest } from "../sdk/tool";
import { readFileTool } from "../tools/read-file";
import { grepTool } from "../tools/grep";
import { globTool } from "../tools/glob";
import { listDirTool } from "../tools/list-dir";
import { gitDiffTool, gitStatusTool } from "../tools/git";
import { lspTool } from "../tools/lsp";
import type { ShellRule } from "../tools/shell-policy";
import type { Tool } from "../tools/types";
import type {
  CompleteParentExecutionSnapshot,
  SubagentBudgetSnapshot,
  SubagentGenerationScope,
} from "./types";

export class SubagentCatalogError extends Error {
  constructor(readonly code: "unknown_agent" | "invalid_request" | "spawn_limit_exceeded", message: string) {
    super(message);
    this.name = "SubagentCatalogError";
  }
}

const INTERNAL_ERRORS = new WeakSet<SubagentCatalogError>();
function catalogError(code: "unknown_agent" | "invalid_request" | "spawn_limit_exceeded", message: string): SubagentCatalogError {
  const error = new SubagentCatalogError(code, message);
  // Brand first, then freeze: the WeakSet still recognizes frozen instances,
  // so `guarded` keeps rethrowing this exact object (#805).
  INTERNAL_ERRORS.add(error);
  return Object.freeze(error);
}

export interface SubagentCatalogRegistry {
  readonly parent: CompleteParentExecutionSnapshot;
  readonly tools: readonly Tool[];
  readonly original?: SubagentGenerationScope;
  getAgent(name: string): AgentEntry | undefined;
}

export interface SubagentResolvedAgent extends AgentEntry {
  readonly tools: string[];
  readonly execution: CompleteParentExecutionSnapshot;
}

interface TargetConstraints {
  permissionMode?: PermissionMode;
  maxTurns?: RunLimit;
  maxRoundsPerTurn?: RunLimit;
  approvalTimeoutMs?: number;
  outputLimitTokens?: number;
  budget?: SubagentBudgetSnapshot;
  protectedPaths?: readonly string[];
  secretEnvNames?: readonly string[];
  allowCritical?: readonly string[];
  allowSensitive?: readonly string[];
  paths?: { ledger: string; audit: string };
}

const GENERAL = ["read_file", "grep", "glob", "list_dir", "git_status", "git_diff", "lsp"] as const;
const EXPLORE = ["read_file", "grep", "glob", "list_dir"] as const;
const BUILTIN = { read_file: readFileTool, grep: grepTool, glob: globTool, list_dir: listDirTool, git_status: gitStatusTool, git_diff: gitDiffTool, lsp: lspTool } as const;
const EXPECTED_MANIFESTS = Object.fromEntries(Object.entries(BUILTIN).map(([name, tool]) => [name, structuredClone(tool.manifest)]));

function fail(code: "unknown_agent" | "invalid_request" | "spawn_limit_exceeded", message: string): never {
  throw catalogError(code, message);
}
const invalid = (): never => fail("invalid_request", "incomplete or invalid subagent catalog scope");
const exhausted = (): never => fail("spawn_limit_exceeded", "cumulative subagent ceiling exhausted");
const strings = (value: unknown): value is readonly string[] => Array.isArray(value) && value.every((item) => typeof item === "string");
const positive = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value > 0;
const nonNegative = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const limit = (value: unknown): value is RunLimit => value === "unlimited" || positive(value);
const rules = (value: unknown): value is readonly ShellRule[] => Array.isArray(value) && value.every((rule) =>
  typeof rule === "object" && rule !== null && typeof rule.match === "string" && ["allow", "ask", "deny"].includes(rule.effect));
const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const pathsValid = (value: unknown): boolean => object(value) && typeof value.ledger === "string" && typeof value.audit === "string";

const INVALID = Symbol("subagent.invalid");
const invalidValue = <T,>(): T => INVALID as T;

function normalizeStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return invalidValue();
  const length = value.length;
  const result: unknown[] = [];
  for (let index = 0; index < length; index += 1) result.push(value[index]);
  return result as readonly string[];
}

function normalizeBudget(value: unknown): SubagentBudgetSnapshot | undefined {
  if (value === undefined) return undefined;
  if (!object(value)) return invalidValue();
  const limitUsd = value.limitUsd;
  const hardCeilingUsd = value.hardCeilingUsd;
  return { limitUsd, ...(hardCeilingUsd === undefined ? {} : { hardCeilingUsd }) } as SubagentBudgetSnapshot;
}

function normalizePaths(value: unknown): { ledger: string; audit: string } {
  if (!object(value)) return invalidValue();
  const ledger = value.ledger;
  const audit = value.audit;
  return { ledger, audit } as { ledger: string; audit: string };
}

function normalizeRules(value: unknown): readonly ShellRule[] {
  if (!Array.isArray(value)) return invalidValue();
  const length = value.length;
  const result: (ShellRule | typeof INVALID)[] = [];
  for (let index = 0; index < length; index += 1) {
    const rule = value[index];
    if (!object(rule)) {
      result.push(INVALID);
      continue;
    }
    const match = rule.match;
    const effect = rule.effect;
    result.push({ match, effect } as ShellRule);
  }
  return result as readonly ShellRule[];
}

function normalizeShell(value: unknown): CompleteParentExecutionSnapshot["shell"] {
  if (!object(value)) return invalidValue();
  const mode = value.mode;
  const sandbox = value.sandbox;
  const rules = normalizeRules(value.rules);
  const approvals = normalizeRules(value.approvals);
  const externalDirectory = value.externalDirectory;
  return {
    mode, sandbox, rules, approvals,
    ...(externalDirectory === undefined ? {} : { externalDirectory }),
  } as CompleteParentExecutionSnapshot["shell"];
}

function normalizeSnapshot(input: CompleteParentExecutionSnapshot): CompleteParentExecutionSnapshot {
  if (!object(input)) invalid();
  const run = input.run;
  const agent = input.agent;
  const cwd = input.cwd;
  const model = input.model;
  const profile = input.profile;
  const allow = normalizeStringArray(input.allow);
  const ceiling = normalizeStringArray(input.ceiling);
  const permission = input.permission;
  const permissionMode = input.permissionMode;
  const maxSteps = input.maxSteps;
  const maxTurns = input.maxTurns;
  const maxRoundsPerTurn = input.maxRoundsPerTurn;
  const approvalTimeoutMs = input.approvalTimeoutMs;
  const outputLimitTokens = input.outputLimitTokens;
  const budget = normalizeBudget(input.budget);
  const protectedPaths = normalizeStringArray(input.protectedPaths);
  const secretEnvNames = normalizeStringArray(input.secretEnvNames);
  const allowCritical = normalizeStringArray(input.allowCritical);
  const allowSensitive = normalizeStringArray(input.allowSensitive);
  const paths = normalizePaths(input.paths);
  const shell = normalizeShell(input.shell);
  return {
    run, agent, cwd, model, ...(profile === undefined ? {} : { profile }), allow, ceiling, permission, permissionMode,
    maxSteps, maxTurns, maxRoundsPerTurn, approvalTimeoutMs, outputLimitTokens,
    ...(budget === undefined ? {} : { budget }), protectedPaths, secretEnvNames, allowCritical, allowSensitive, paths, shell,
  } as CompleteParentExecutionSnapshot;
}

function budgetValid(value: SubagentBudgetSnapshot | undefined): boolean {
  if (value === undefined) return true;
  if (!object(value)) return false;
  return (value.limitUsd === null || nonNegative(value.limitUsd))
    && (value.hardCeilingUsd === undefined || nonNegative(value.hardCeilingUsd));
}

function assertComplete(input: CompleteParentExecutionSnapshot): void {
  if (!object(input)) invalid();
  if (typeof input.run !== "string" || input.run.length === 0 || typeof input.agent !== "string" || input.agent.length === 0
    || typeof input.cwd !== "string" || input.cwd.length === 0 || typeof input.model !== "string" || input.model.length === 0
    || (input.profile !== undefined && (typeof input.profile !== "string" || input.profile.length === 0))
    || !strings(input.allow) || !strings(input.ceiling) || !isAgentPermission(input.permission) || !isPermissionMode(input.permissionMode)
    || !positive(input.maxSteps) || !limit(input.maxTurns) || !limit(input.maxRoundsPerTurn)
    || !nonNegative(input.approvalTimeoutMs) || !positive(input.outputLimitTokens) || !budgetValid(input.budget)
    || !strings(input.protectedPaths) || !strings(input.secretEnvNames) || !strings(input.allowCritical) || !strings(input.allowSensitive)
    || !pathsValid(input.paths)
    || typeof input.shell !== "object" || input.shell === null || (input.shell.mode !== "host" && input.shell.mode !== "off")
    || (input.shell.sandbox !== true && input.shell.sandbox !== false && input.shell.sandbox !== "auto" && input.shell.sandbox !== "docker")
    || !rules(input.shell.rules) || !rules(input.shell.approvals)
    || (input.shell.externalDirectory !== undefined && !["allow", "ask", "deny"].includes(input.shell.externalDirectory))) invalid();
}

function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
  if (typeof value !== "object" || value === null || seen.has(value)) return value;
  seen.add(value);
  Object.freeze(value);
  for (const nested of Object.values(value)) deepFreeze(nested, seen);
  return value;
}

const unique = (values: readonly string[]): string[] => [...new Set(values)];
const absolute = (cwd: string, values: readonly string[]): string[] => values.map((value) => resolvePath(cwd, value));
const resolvedPaths = (cwd: string, paths: { ledger: string; audit: string }) => ({
  ledger: resolvePath(cwd, paths.ledger), audit: resolvePath(cwd, paths.audit),
});

function guarded<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    let branded = false;
    try { branded = (typeof error === "object" || typeof error === "function") && error !== null && INTERNAL_ERRORS.has(error as SubagentCatalogError); } catch { /* hostile values are unbranded */ }
    if (branded) throw error;
    throw catalogError("invalid_request", "incomplete or invalid subagent catalog scope");
  }
}

export function captureParentExecutionSnapshot(input: CompleteParentExecutionSnapshot): CompleteParentExecutionSnapshot {
  return guarded(() => {
    const normalized = normalizeSnapshot(input);
    assertComplete(normalized);
    const paths = resolvedPaths(normalized.cwd, normalized.paths);
    return deepFreeze({
      run: normalized.run, agent: normalized.agent, cwd: normalized.cwd, model: normalized.model,
      ...(normalized.profile === undefined ? {} : { profile: normalized.profile }),
      allow: [...normalized.allow], ceiling: [...normalized.ceiling], permission: normalized.permission, permissionMode: normalized.permissionMode,
      maxSteps: normalized.maxSteps, maxTurns: normalized.maxTurns, maxRoundsPerTurn: normalized.maxRoundsPerTurn,
      approvalTimeoutMs: normalized.approvalTimeoutMs, outputLimitTokens: normalized.outputLimitTokens,
      ...(normalized.budget === undefined ? {} : { budget: normalized.budget }),
      protectedPaths: unique([...absolute(normalized.cwd, normalized.protectedPaths), paths.ledger, paths.audit]),
      secretEnvNames: unique(normalized.secretEnvNames), allowCritical: unique(normalized.allowCritical), allowSensitive: unique(normalized.allowSensitive),
      paths, shell: normalized.shell,
    });
  });
}

function trustedTools(tools: readonly Tool[]): ReadonlySet<string> {
  const grouped = new Map<string, Tool[]>();
  for (const tool of tools) {
    try {
      const manifest = validateManifest(tool.manifest);
      if (!(manifest.name in BUILTIN)) continue;
      grouped.set(manifest.name, [...(grouped.get(manifest.name) ?? []), tool]);
    } catch { /* invalid origin/manifest is discarded */ }
  }
  const trusted = new Set<string>();
  for (const [name, expected] of Object.entries(BUILTIN)) {
    const candidates = grouped.get(name);
    if (candidates?.length !== 1) continue;
    const candidate = candidates[0]!;
    if (candidate !== expected || JSON.stringify(candidate.manifest) !== JSON.stringify(EXPECTED_MANIFESTS[name])) continue;
    trusted.add(name);
  }
  return trusted;
}

const intersect = (values: readonly (readonly string[])[]): string[] => {
  const [first, ...rest] = values;
  return (first ?? []).filter((value) => rest.every((right) => right.includes(value)));
};
const minNumber = (...values: (number | undefined)[]): number | undefined => values.reduce<number | undefined>((best, value) => value === undefined ? best : best === undefined ? value : Math.min(best, value), undefined);
const minLimit = (...values: (RunLimit | undefined)[]): RunLimit | undefined => values.reduce<RunLimit | undefined>((best, value) => {
  if (value === undefined) return best;
  if (best === undefined || best === "unlimited") return value;
  if (value === "unlimited") return best;
  return Math.min(best, value);
}, undefined);
const minTimeout = (...values: (number | undefined)[]): number | undefined => values.reduce<number | undefined>((best, value) => {
  if (value === undefined) return best;
  if (best === undefined || best === 0) return value;
  if (value === 0) return best;
  return Math.min(best, value);
}, undefined);
const modeRank: Record<PermissionMode, number> = { ask: 0, "allow-edits": 1, bypass: 2 };
const minMode = (...values: (PermissionMode | undefined)[]): PermissionMode => values.reduce<PermissionMode>((best, value) =>
  value === undefined ? best : modeRank[value] < modeRank[best] ? value : best, "ask");
const remaining = (value: number, used: number): number => {
  const left = value - used;
  if (left <= 0) exhausted();
  return left;
};
const remainingLimit = (value: RunLimit, used: number): RunLimit => value === "unlimited" ? value : remaining(value, used);

function minimumBudget(...values: (SubagentBudgetSnapshot | undefined)[]): SubagentBudgetSnapshot | undefined {
  const present = values.filter((value) => value !== undefined);
  if (present.length === 0) return undefined;
  const limits = present.map((value) => value.limitUsd).filter((value): value is number => typeof value === "number");
  const ceilings = present.map((value) => value.hardCeilingUsd).filter((value): value is number => typeof value === "number");
  const limitUsd = limits.length === 0 ? null : Math.min(...limits);
  const hardCeilingUsd = ceilings.length === 0 ? undefined : Math.min(...ceilings);
  return { limitUsd, ...(hardCeilingUsd === undefined ? {} : { hardCeilingUsd }) };
}

function normalizeModelRouting(value: unknown): AgentEntry["modelRouting"] {
  if (value === undefined) return undefined;
  if (!object(value)) return invalidValue();
  const cheapModel = value.cheapModel;
  const strongModel = value.strongModel;
  return {
    ...(cheapModel === undefined ? {} : { cheapModel }),
    ...(strongModel === undefined ? {} : { strongModel }),
  } as AgentEntry["modelRouting"];
}

function normalizeTarget(target: (AgentEntry & TargetConstraints) | undefined): (AgentEntry & TargetConstraints) | undefined {
  if (target === undefined) return undefined;
  if (!object(target)) invalid();
  const model = target.model;
  const profile = target.profile;
  const maxSteps = target.maxSteps;
  const toolsInput = target.tools;
  const tools = toolsInput === undefined ? undefined : normalizeStringArray(toolsInput);
  const permission = target.permission;
  const systemPrompt = target.systemPrompt;
  const modelRouting = normalizeModelRouting(target.modelRouting);
  const permissionMode = target.permissionMode;
  const maxTurns = target.maxTurns;
  const maxRoundsPerTurn = target.maxRoundsPerTurn;
  const approvalTimeoutMs = target.approvalTimeoutMs;
  const outputLimitTokens = target.outputLimitTokens;
  const budget = normalizeBudget(target.budget);
  const protectedPathsInput = target.protectedPaths;
  const protectedPaths = protectedPathsInput === undefined ? undefined : normalizeStringArray(protectedPathsInput);
  const secretEnvNamesInput = target.secretEnvNames;
  const secretEnvNames = secretEnvNamesInput === undefined ? undefined : normalizeStringArray(secretEnvNamesInput);
  const allowCriticalInput = target.allowCritical;
  const allowCritical = allowCriticalInput === undefined ? undefined : normalizeStringArray(allowCriticalInput);
  const allowSensitiveInput = target.allowSensitive;
  const allowSensitive = allowSensitiveInput === undefined ? undefined : normalizeStringArray(allowSensitiveInput);
  const pathsInput = target.paths;
  const paths = pathsInput === undefined ? undefined : normalizePaths(pathsInput);
  return {
    model, ...(profile === undefined ? {} : { profile }), ...(maxSteps === undefined ? {} : { maxSteps }),
    ...(tools === undefined ? {} : { tools }), ...(permission === undefined ? {} : { permission }),
    ...(systemPrompt === undefined ? {} : { systemPrompt }), ...(modelRouting === undefined ? {} : { modelRouting }),
    ...(permissionMode === undefined ? {} : { permissionMode }), ...(maxTurns === undefined ? {} : { maxTurns }),
    ...(maxRoundsPerTurn === undefined ? {} : { maxRoundsPerTurn }), ...(approvalTimeoutMs === undefined ? {} : { approvalTimeoutMs }),
    ...(outputLimitTokens === undefined ? {} : { outputLimitTokens }), ...(budget === undefined ? {} : { budget }),
    ...(protectedPaths === undefined ? {} : { protectedPaths }), ...(secretEnvNames === undefined ? {} : { secretEnvNames }),
    ...(allowCritical === undefined ? {} : { allowCritical }), ...(allowSensitive === undefined ? {} : { allowSensitive }),
    ...(paths === undefined ? {} : { paths }),
  } as AgentEntry & TargetConstraints;
}

function normalizeOriginal(original: SubagentGenerationScope | undefined): { snapshot: CompleteParentExecutionSnapshot; usage: SubagentGenerationScope["usage"] } | undefined {
  if (original === undefined) return undefined;
  if (!object(original)) invalid();
  const snapshot = captureParentExecutionSnapshot(original.snapshot as CompleteParentExecutionSnapshot);
  const usageInput = original.usage;
  if (!object(usageInput)) invalid();
  const usage = {
    steps: usageInput.steps, turns: usageInput.turns,
    rounds: usageInput.rounds, costUsd: usageInput.costUsd,
  };
  if (!nonNegative(usage.steps) || !nonNegative(usage.turns) || !nonNegative(usage.rounds) || !nonNegative(usage.costUsd)
    || !Number.isInteger(usage.steps) || !Number.isInteger(usage.turns) || !Number.isInteger(usage.rounds)) invalid();
  return { snapshot, usage };
}

function validateTarget(target: (AgentEntry & TargetConstraints) | undefined): void {
  if (target === undefined) return;
  if (!object(target)) invalid();
  if (typeof target.model !== "string" || target.model.length === 0
    || (target.profile !== undefined && (typeof target.profile !== "string" || target.profile.length === 0))
    || (target.maxSteps !== undefined && !positive(target.maxSteps)) || (target.tools !== undefined && !strings(target.tools))
    || (target.permission !== undefined && !isAgentPermission(target.permission))
    || (target.systemPrompt !== undefined && typeof target.systemPrompt !== "string")
    || (target.modelRouting !== undefined && (typeof target.modelRouting !== "object" || target.modelRouting === null || Array.isArray(target.modelRouting)
      || (target.modelRouting.cheapModel !== undefined && typeof target.modelRouting.cheapModel !== "string")
      || (target.modelRouting.strongModel !== undefined && typeof target.modelRouting.strongModel !== "string")))
    || (target.permissionMode !== undefined && !isPermissionMode(target.permissionMode))
    || (target.maxTurns !== undefined && !limit(target.maxTurns)) || (target.maxRoundsPerTurn !== undefined && !limit(target.maxRoundsPerTurn))
    || (target.approvalTimeoutMs !== undefined && !nonNegative(target.approvalTimeoutMs))
    || (target.outputLimitTokens !== undefined && !positive(target.outputLimitTokens)) || !budgetValid(target.budget)
    || (target.protectedPaths !== undefined && !strings(target.protectedPaths))
    || (target.secretEnvNames !== undefined && !strings(target.secretEnvNames))
    || (target.allowCritical !== undefined && !strings(target.allowCritical))
    || (target.allowSensitive !== undefined && !strings(target.allowSensitive))
    || (target.paths !== undefined && !pathsValid(target.paths))) invalid();
}

export function resolveSubagentAgent(name: string, registry: SubagentCatalogRegistry): SubagentResolvedAgent {
  return guarded(() => {
    const parent = captureParentExecutionSnapshot(registry.parent);
    const original = normalizeOriginal(registry.original);
    const configured = registry.getAgent(name);
    if (configured === undefined && name !== "general" && name !== "explore") fail("unknown_agent", "unknown subagent agent");
    const target = normalizeTarget(configured);
    validateTarget(target);
    const originalSnapshot = original?.snapshot;
    const role = name === "explore" ? EXPLORE : GENERAL;
    const requested = target?.tools ?? role;
    const trusted = trustedTools(registry.tools);
    const allowed = intersect([role, requested, parent.allow, parent.ceiling, ...(originalSnapshot === undefined ? [] : [originalSnapshot.allow, originalSnapshot.ceiling]), [...trusted]]);
    const tools = role.filter((tool) => allowed.includes(tool));
    const usage = original?.usage ?? { steps: 0, turns: 0, rounds: 0, costUsd: 0 };
    const maxSteps = remaining(minNumber(parent.maxSteps, target?.maxSteps, originalSnapshot?.maxSteps) ?? 1, usage.steps);
    const maxTurns = remainingLimit(minLimit(parent.maxTurns, target?.maxTurns, originalSnapshot?.maxTurns) ?? "unlimited", usage.turns);
    const maxRoundsPerTurn = remainingLimit(minLimit(parent.maxRoundsPerTurn, target?.maxRoundsPerTurn, originalSnapshot?.maxRoundsPerTurn) ?? "unlimited", usage.rounds);
    const approvalTimeoutMs = minTimeout(parent.approvalTimeoutMs, target?.approvalTimeoutMs, originalSnapshot?.approvalTimeoutMs) ?? 0;
    const outputLimitTokens = minNumber(parent.outputLimitTokens, target?.outputLimitTokens, originalSnapshot?.outputLimitTokens) ?? 1;
    const budget = minimumBudget(parent.budget, target?.budget, originalSnapshot?.budget);
    const remainingBudget = budget === undefined ? undefined : {
      limitUsd: budget.limitUsd === null ? null : remaining(budget.limitUsd, usage.costUsd),
      ...(budget.hardCeilingUsd === undefined ? {} : { hardCeilingUsd: remaining(budget.hardCeilingUsd, usage.costUsd) }),
    };
    const model = target?.model ?? originalSnapshot?.model ?? parent.model;
    const profile = target?.profile ?? (target === undefined ? originalSnapshot?.profile ?? parent.profile : undefined);
    const paths = parent.paths;
    const protectedPaths = unique([
      ...parent.protectedPaths, ...(target?.protectedPaths === undefined ? [] : absolute(parent.cwd, target.protectedPaths)),
      ...(originalSnapshot?.protectedPaths ?? []), paths.ledger, paths.audit,
      ...(target?.paths === undefined ? [] : Object.values(resolvedPaths(parent.cwd, target.paths))),
      ...(originalSnapshot === undefined ? [] : [originalSnapshot.paths.ledger, originalSnapshot.paths.audit]),
    ]);
    const allowCritical = intersect([
      parent.allowCritical, ...(target?.allowCritical === undefined ? [] : [target.allowCritical]),
      ...(originalSnapshot === undefined ? [] : [originalSnapshot.allowCritical]),
    ]);
    const execution: CompleteParentExecutionSnapshot = {
      run: parent.run, agent: parent.agent, cwd: parent.cwd, model,
      ...(profile === undefined ? {} : { profile }), allow: tools, ceiling: tools,
      permission: "read-only", permissionMode: minMode(parent.permissionMode, target?.permissionMode, originalSnapshot?.permissionMode),
      maxSteps, maxTurns, maxRoundsPerTurn, approvalTimeoutMs, outputLimitTokens,
      ...(remainingBudget === undefined ? {} : { budget: remainingBudget }), protectedPaths,
      secretEnvNames: unique([...parent.secretEnvNames, ...(target?.secretEnvNames ?? []), ...(originalSnapshot?.secretEnvNames ?? [])]),
      allowCritical,
      allowSensitive: unique([...parent.allowSensitive, ...(target?.allowSensitive ?? []), ...(originalSnapshot?.allowSensitive ?? [])]),
      paths, shell: { mode: "off", sandbox: false, rules: [], approvals: [] },
    };
    return deepFreeze({
      model, ...(profile === undefined ? {} : { profile }), maxSteps, tools, permission: "read-only" as const,
      ...(target?.systemPrompt === undefined ? {} : { systemPrompt: target.systemPrompt }),
      ...(target?.modelRouting === undefined ? {} : { modelRouting: target.modelRouting }),
      execution,
    });
  });
}
