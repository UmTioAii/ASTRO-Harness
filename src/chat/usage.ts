/**
 * `/usage` (#63 residual T2): session and budget usage lines.
 * Pure, no I/O; unknown price is "n/a", never zero (B6).
 */
import type { BudgetStatus } from "../budget";
import { cardFor, formatOverrideNotes, overrideNotes } from "../models/overrides";
import { PROVIDER_CATALOG, type CatalogEntry } from "../providers/catalog";
import type { CodexUsageLimits, CodexUsageWindow } from "../providers/codex-oauth";
import type { QuotaStatus } from "../quota";
import type { SessionSnapshot } from "./agent-session";

/**
 * Provider-scoped usage for `/usage` (#1001): presence means the active
 * provider is `codex-oauth` and its line replaces the session token line.
 */
export interface ProviderUsage {
  provider: "codex-oauth";
  /** `undefined` = the fetch failed or timed out; renders `n/a`. */
  usage: CodexUsageLimits | undefined;
}

function money(value: number | null): string {
  return value === null ? "n/a" : `US$ ${value.toFixed(6)}`;
}

function pct(ratio: number | null): string {
  return ratio === null ? "n/a" : `${Math.round(ratio * 100)}%`;
}

/** Session line: tokens and cost for both profiles; turn/round counters only in Control. */
export function sessionUsageLine(snapshot: SessionSnapshot): string {
  const counters = snapshot.preset === "control"
    ? `${snapshot.turns} turn(s) · ${snapshot.rounds ?? 0} round(s) · `
    : "";
  return `session usage: ${counters}in ${snapshot.tokensIn} / out ${snapshot.tokensOut} tokens · cost ${money(snapshot.costUsd)}`;
}

/** Budget line from the status derived from the ledger (flags at the end). */
export function budgetLine(status: BudgetStatus): string {
  const spend = money(status.spentUsd);
  const flags = [
    status.warning ? "⚠ warning" : undefined,
    status.exhausted ? "EXHAUSTED" : undefined,
    status.ceilingHit ? "CEILING REACHED" : undefined,
  ].filter((flag) => flag !== undefined);
  const base = status.limitUsd === null
    ? `budget ${status.scope}: spend ${spend} (no limit)`
    : `budget ${status.scope}: spend ${spend} / limit ${money(status.limitUsd)} (${pct(status.ratio)}) · remaining ${money(status.remainingUsd)} · warning at ${pct(status.warnAt)}`;
  return flags.length === 0 ? base : `${base} · ${flags.join(" · ")}`;
}

/** Short budget segment for the TUI status bar. */
export function budgetSegment(status: BudgetStatus): string {
  const spend = money(status.spentUsd);
  return status.limitUsd === null
    ? `budget: spend ${spend}`
    : `budget: ${pct(status.ratio)} · ${spend}/${money(status.limitUsd)}`;
}

/** Short quota segment for the domain toast in the TUI (#64). */
export function quotaSegment(status: QuotaStatus): string {
  const parts: string[] = [];
  if (status.dailyTokens !== undefined) {
    parts.push(`${pct(status.dailyTokens.ratio)} of daily tokens (${status.dailyTokens.used}/${status.dailyTokens.limit})`);
  }
  if (status.monthlyCostUsd !== undefined) {
    if (!status.monthlyCostUsd.known) {
      // #476: a partial sum is not a total; show n/a with the limit
      parts.push(`n/a of monthly cost (limit US$ ${status.monthlyCostUsd.limit.toFixed(2)})`);
    } else {
      const used = status.monthlyCostUsd.used.toFixed(2);
      const limit = status.monthlyCostUsd.limit.toFixed(2);
      parts.push(`${pct(status.monthlyCostUsd.ratio)} of monthly cost (US$ ${used}/US$ ${limit})`);
    }
  }
  return `quota ${status.quotaDomain}: ${parts.join(" · ")}`;
}

/** Codex line (#1001): both windows, or `n/a` when the fetch failed (fail-soft). */
export function codexUsageLine(usage: CodexUsageLimits | undefined): string {
  if (usage === undefined) return "codex usage: n/a (unavailable)";
  const window = (label: string, item: CodexUsageWindow): string =>
    `${label}: ${Math.round(item.usedPercent)}% used (resets ${item.resetsAt})`;
  return `codex usage: ${window("5h", usage.fiveHour)} · ${window("weekly", usage.weekly)}`;
}

/**
 * `/usage` lines: session always — or the codex windows line when the active
 * provider is codex-oauth (#1001); model override and budget when they exist.
 */
export function usageLines(
  snapshot: SessionSnapshot,
  budget: BudgetStatus | undefined,
  entries: readonly CatalogEntry[] = PROVIDER_CATALOG,
  providerUsage?: ProviderUsage,
): string[] {
  const card = cardFor(snapshot.model, entries);
  const notes = card === undefined ? [] : overrideNotes(card);
  return [
    ...(providerUsage === undefined ? [sessionUsageLine(snapshot)] : [codexUsageLine(providerUsage.usage)]),
    ...(notes.length === 0 ? [] : [`model ${snapshot.model}: ${formatOverrideNotes(notes)}`]),
    ...(budget === undefined ? [] : [budgetLine(budget)]),
  ];
}
