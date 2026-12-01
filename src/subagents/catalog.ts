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
  ParentExecutionSnapshot,
  SubagentBudgetSnapshot,
  SubagentGenerationScope,
} from "./types";

export class SubagentCatalogError extends Error {
  constructor(readonly code: "unknown_agent" | "invalid_request" | "spawn_limit_exceeded", message: string) {
    super(message);
    this.name = "SubagentCatalogError";
  }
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
  throw new SubagentCatalogError(code, message);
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

export function captureParentExecutionSnapshot(input: CompleteParentExecutionSnapshot): CompleteParentExecutionSnapshot {
  assertComplete(input);
  const paths = resolvedPaths(input.cwd, input.paths);
  return deepFreeze({
    run: input.run, agent: input.agent, cwd: input.cwd, model: input.model,
    ...(input.profile === undefined ? {} : { profile: input.profile }),
    allow: [...input.allow], ceiling: [...input.ceiling], permission: input.permission, permissionMode: input.permissionMode,
    maxSteps: input.maxSteps, maxTurns: input.maxTurns, maxRoundsPerTurn: input.maxRoundsPerTurn,
    approvalTimeoutMs: input.approvalTimeoutMs, outputLimitTokens: input.outputLimitTokens,
    ...(input.budget === undefined ? {} : { budget: {
      limitUsd: input.budget.limitUsd,
      ...(input.budget.hardCeilingUsd === undefined ? {} : { hardCeilingUsd: input.budget.hardCeilingUsd }),
    } }),
    protectedPaths: unique([...absolute(input.cwd, input.protectedPaths), paths.ledger, paths.audit]),
    secretEnvNames: unique(input.secretEnvNames), allowCritical: unique(input.allowCritical), allowSensitive: unique(input.allowSensitive),
    paths,
    shell: {
      mode: input.shell.mode, sandbox: input.shell.sandbox,
      rules: input.shell.rules.map((rule) => ({ match: rule.match, effect: rule.effect })),
      approvals: input.shell.approvals.map((rule) => ({ match: rule.match, effect: rule.effect })),
      ...(input.shell.externalDirectory === undefined ? {} : { externalDirectory: input.shell.externalDirectory }),
    },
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

function validateOriginal(original: SubagentGenerationScope | undefined): void {
  if (original === undefined) return;
  if (!object(original)) invalid();
  assertComplete(original.snapshot as CompleteParentExecutionSnapshot);
  if (!object(original.usage)) invalid();
  const usage = original.usage;
  if (!nonNegative(usage.steps) || !nonNegative(usage.turns) || !nonNegative(usage.rounds) || !nonNegative(usage.costUsd)
    || !Number.isInteger(usage.steps) || !Number.isInteger(usage.turns) || !Number.isInteger(usage.rounds)) invalid();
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
  assertComplete(registry.parent);
  validateOriginal(registry.original);
  const configured = registry.getAgent(name);
  if (configured === undefined && name !== "general" && name !== "explore") fail("unknown_agent", "unknown subagent agent");
  const parent = captureParentExecutionSnapshot(registry.parent);
  const original = registry.original === undefined ? undefined : captureParentExecutionSnapshot(registry.original.snapshot as CompleteParentExecutionSnapshot);
  const target = configured as (AgentEntry & TargetConstraints) | undefined;
  validateTarget(target);
  const role = name === "explore" ? EXPLORE : GENERAL;
  const requested = target?.tools ?? role;
  const trusted = trustedTools(registry.tools);
  const allowed = intersect([role, requested, parent.allow, parent.ceiling, ...(original === undefined ? [] : [original.allow, original.ceiling]), [...trusted]]);
  const tools = role.filter((tool) => allowed.includes(tool));
  const usage = registry.original?.usage ?? { steps: 0, turns: 0, rounds: 0, costUsd: 0 };
  const maxSteps = remaining(minNumber(parent.maxSteps, target?.maxSteps, original?.maxSteps) ?? 1, usage.steps);
  const maxTurns = remainingLimit(minLimit(parent.maxTurns, target?.maxTurns, original?.maxTurns) ?? "unlimited", usage.turns);
  const maxRoundsPerTurn = remainingLimit(minLimit(parent.maxRoundsPerTurn, target?.maxRoundsPerTurn, original?.maxRoundsPerTurn) ?? "unlimited", usage.rounds);
  const approvalTimeoutMs = minTimeout(parent.approvalTimeoutMs, target?.approvalTimeoutMs, original?.approvalTimeoutMs) ?? 0;
  const outputLimitTokens = minNumber(parent.outputLimitTokens, target?.outputLimitTokens, original?.outputLimitTokens) ?? 1;
  const budget = minimumBudget(parent.budget, target?.budget, original?.budget);
  const remainingBudget = budget === undefined ? undefined : {
    limitUsd: budget.limitUsd === null ? null : remaining(budget.limitUsd, usage.costUsd),
    ...(budget.hardCeilingUsd === undefined ? {} : { hardCeilingUsd: remaining(budget.hardCeilingUsd, usage.costUsd) }),
  };
  const model = target?.model ?? original?.model ?? parent.model;
  const profile = target?.profile ?? (target === undefined ? original?.profile ?? parent.profile : undefined);
  const paths = parent.paths;
  const protectedPaths = unique([
    ...parent.protectedPaths, ...(target?.protectedPaths === undefined ? [] : absolute(parent.cwd, target.protectedPaths)),
    ...(original?.protectedPaths ?? []), paths.ledger, paths.audit,
    ...(target?.paths === undefined ? [] : Object.values(resolvedPaths(parent.cwd, target.paths))),
    ...(original === undefined ? [] : [original.paths.ledger, original.paths.audit]),
  ]);
  const allowCritical = intersect([
    parent.allowCritical, ...(target?.allowCritical === undefined ? [] : [target.allowCritical]),
    ...(original === undefined ? [] : [original.allowCritical]),
  ]);
  const execution: CompleteParentExecutionSnapshot = {
    run: parent.run, agent: parent.agent, cwd: parent.cwd, model,
    ...(profile === undefined ? {} : { profile }), allow: tools, ceiling: tools,
    permission: "read-only", permissionMode: minMode(parent.permissionMode, target?.permissionMode, original?.permissionMode),
    maxSteps, maxTurns, maxRoundsPerTurn, approvalTimeoutMs, outputLimitTokens,
    ...(remainingBudget === undefined ? {} : { budget: remainingBudget }), protectedPaths,
    secretEnvNames: unique([...parent.secretEnvNames, ...(target?.secretEnvNames ?? []), ...(original?.secretEnvNames ?? [])]),
    allowCritical,
    allowSensitive: unique([...parent.allowSensitive, ...(target?.allowSensitive ?? []), ...(original?.allowSensitive ?? [])]),
    paths, shell: { mode: "off", sandbox: false, rules: [], approvals: [] },
  };
  return deepFreeze({
    model, ...(profile === undefined ? {} : { profile }), maxSteps, tools, permission: "read-only" as const,
    ...(target?.systemPrompt === undefined ? {} : { systemPrompt: target.systemPrompt }),
    ...(target?.modelRouting === undefined ? {} : { modelRouting: {
      ...(target.modelRouting.cheapModel === undefined ? {} : { cheapModel: target.modelRouting.cheapModel }),
      ...(target.modelRouting.strongModel === undefined ? {} : { strongModel: target.modelRouting.strongModel }),
    } }),
    execution,
  });
}
