/** Harness config summary for `/config` (#273): pure, no I/O. */
import type { AstroConfig, BudgetConfig } from "../core/config";
import type { EditableConfigKey } from "../core/config-edit";
import { DEFAULT_APPROVAL_TIMEOUT_MS, type PermissionMode } from "../permissions";

export interface CostLine {
  /** Model `provider/id`. */
  ref: string;
  inputPerM: number;
  outputPerM: number;
}

export interface ConfigSummary {
  configPath: string;
  /** Single work limit in steps per task (`agent.maxSteps`). */
  maxSteps: number;
  permissionMode: PermissionMode;
  /** `permissions.approvalTimeoutMs` as text; `0` = off (#526). */
  approvalTimeoutMs: string;
  /** One line per model with a declared price (`pricing` overrides `model.price`). */
  costs: CostLine[];
  budget: string;
  /** Current values of the knobs editable via /config (#558), as text. */
  knobs: { key: EditableConfigKey; value: string }[];
}

function budgetText(budget: BudgetConfig | undefined): string {
  if (budget === undefined) return "no budget";
  const limit = budget.limitUsd === null
    ? "no limit (use-as-you-go)"
    : `US$ ${budget.limitUsd.toFixed(2)}`;
  const ceiling = budget.hardCeilingUsd === undefined
    ? ""
    : ` · ceiling US$ ${budget.hardCeilingUsd.toFixed(2)}`;
  return `${budget.scope} · limit ${limit} · warning at ${Math.round(budget.warnAt * 100)}% · when exceeded: ${budget.onExceed}${ceiling}`;
}

/** Approval ceiling text (#526): absent uses the executor default; `0` disables it. */
function approvalTimeoutText(value: number | undefined): string {
  if (value === undefined) return `${DEFAULT_APPROVAL_TIMEOUT_MS} (default)`;
  return value === 0 ? "off" : String(value);
}

/** Editable knobs with the current value in the config (missing section = knob not listed). */
function knobEntries(config: AstroConfig): { key: EditableConfigKey; value: string }[] {
  const fmt = (value: number | null): string => (value === null ? "null" : String(value));
  const knobs: { key: EditableConfigKey; value: string }[] = [
    { key: "preset", value: config.preset },
    ...(config.preset === "control" ? [
      { key: "run.maxTurns" as const, value: String(config.run?.maxTurns ?? 500) },
      { key: "run.maxRoundsPerTurn" as const, value: String(config.run?.maxRoundsPerTurn ?? config.agent.maxSteps) },
    ] : []),
    { key: "permissions.mode", value: config.permissions.mode },
  ];
  const budget = config.budget;
  if (budget !== undefined) {
    knobs.push(
      { key: "budget.scope", value: budget.scope },
      { key: "budget.limitUsd", value: fmt(budget.limitUsd) },
      { key: "budget.warnAt", value: String(budget.warnAt) },
      { key: "budget.onExceed", value: budget.onExceed },
      ...(budget.hardCeilingUsd === undefined
        ? []
        : [{ key: "budget.hardCeilingUsd" as const, value: fmt(budget.hardCeilingUsd) }]),
    );
  }
  const team = config.team;
  if (team !== undefined) {
    for (const name of ["projectBudgetUsd", "sessionBudgetUsd", "weekBudgetUsd"] as const) {
      const value = team[name];
      if (value !== undefined) knobs.push({ key: `team.${name}` as EditableConfigKey, value: fmt(value) });
    }
  }
  const tui = config.tui;
  if (tui !== undefined) {
    knobs.push(
      { key: "tui.verbosity" as EditableConfigKey, value: tui.verbosity ?? "standard" },
      { key: "tui.streamThrottleMs" as EditableConfigKey, value: String(tui.streamThrottleMs ?? 40) },
    );
  }
  return knobs;
}

/** Builds the summary from the loaded config; `mode` is the active session mode. */
export function configSummaryOf(config: AstroConfig, configPath: string, mode: PermissionMode): ConfigSummary {
  const costs: CostLine[] = [];
  for (const model of config.models) {
    const ref = `${model.provider}/${model.id}`;
    const price = config.pricing?.[ref] ?? model.price; // global pricing beats model.price (C6)
    if (price === undefined) continue;
    costs.push({ ref, inputPerM: price.inputPerM, outputPerM: price.outputPerM });
  }
  return {
    configPath,
    maxSteps: config.agent.maxSteps,
    permissionMode: mode,
    approvalTimeoutMs: approvalTimeoutText(config.permissions.approvalTimeoutMs),
    costs,
    budget: budgetText(config.budget),
    knobs: knobEntries(config),
  };
}

/** Lines shown in the REPL (`/config`) and on the TUI screen. */
export function configLines(summary: ConfigSummary, trustedFolders: readonly string[]): string[] {
  const money = (value: number): string => `US$ ${value.toFixed(2)}/M`;
  return [
    `config: ${summary.configPath}`,
    ...summary.knobs.flatMap(({ key, value }) => key === "run.maxTurns" || key === "run.maxRoundsPerTurn" ? [`${key}: ${value}`] : []),
    `permissions.mode: ${summary.permissionMode}`,
    `permissions.approvalTimeoutMs: ${summary.approvalTimeoutMs}`,
    `budget: ${summary.budget}`,
    ...(summary.costs.length === 0
      ? ["costs: no declared price"]
      : [
          "costs per model:",
          ...summary.costs.map((cost) => `  ${cost.ref}: in ${money(cost.inputPerM)} · out ${money(cost.outputPerM)}`),
        ]),
    ...(trustedFolders.length === 0
      ? ["trusted folders: none"]
      : ["trusted folders:", ...trustedFolders.map((folder) => `  ${folder}`)]),
  ];
}
