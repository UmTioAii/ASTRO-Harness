/** Status footer of the TUI (zone 4): only fields with a value, one line (#480, #595). */
import { sanitizePromptText } from "../sanitize-external";
import { packageVersion as manifestVersion } from "../version";
import type { ThemeColors } from "./theme";

let cachedVersion: string | undefined;

/** Version from `src/version.ts` (module cache); "unknown" when absent. */
export function packageVersion(): string {
  if (cachedVersion !== undefined) return cachedVersion;
  cachedVersion = manifestVersion() ?? "unknown";
  return cachedVersion;
}

export interface FooterData {
  place: string;
  tokensIn: number;
  tokensOut: number;
  costUsd: number | null;
}

/**
 * Footer (#480): only fields with a value. Tokens and known cost stay; the
 * conversation carries no turn, round or tool counter (#594). The model lives
 * in the timeline status zone, never here.
 */
export function footerBase(data: FooterData): string {
  const parts = [data.place];
  if (data.tokensIn + data.tokensOut > 0) parts.push(`${data.tokensIn}/${data.tokensOut} tokens`);
  if (data.costUsd !== null) parts.push(`US$ ${data.costUsd.toFixed(6)}`);
  return parts.join(" · ");
}

/** Model segment of zone 4: a redacted one-line field, same rule as the timeline (I-03). */
export function footerModel(model: string): string {
  return sanitizePromptText(model);
}

/** Mode indicator colour: only `bypass` warns (#270). */
export function modeColor(mode: string | undefined, colors: ThemeColors): string | undefined {
  return mode === "bypass" ? colors.error : undefined;
}

/**
 * Persistent bypass banner (#270, #714): names the host risk in English and is
 * rendered in the alert colour via `modeColor`. Absent for every other mode.
 */
export function modeBanner(mode: string | undefined): string | undefined {
  return mode === "bypass"
    ? "bypass active: every command runs on the host with your authority, no per-command review"
    : undefined;
}

/** Budget segment colour (#480): ceiling in error, warning in yellow. */
export function budgetColor(
  budget: { warning: boolean; exhausted: boolean; ceilingHit: boolean },
  colors: ThemeColors,
): string | undefined {
  if (budget.exhausted || budget.ceilingHit) return colors.error;
  return budget.warning ? colors.warning : undefined;
}

/** F12 (#895, #512): two-sided footer data. Left: model+folder; right: cost, budget, mode. */
export interface FooterColumnsData {
  model: string;
  place: string;
  costUsd: number | null;
  budget?: string;
  mode: string;
}

export interface FooterColumns {
  model: string;
  place: string;
  cost?: string;
  budget?: string;
  mode: string;
}

const FOOTER_SEPARATOR = " · ";
/** Keep at least this many columns of the folder before dropping an optional right field. */
const MIN_PLACE = 8;

function truncateLine(text: string, max: number): string {
  if (max <= 0) return "";
  if (text.length <= max) return text;
  if (max === 1) return "…";
  return `${text.slice(0, max - 1)}…`;
}

/**
 * F12 (#895): fits the footer in one line. Labels are gone; the folder is truncated
 * with `…` and, when the width cannot hold the right side, cost then budget are
 * dropped before the mode. Returns the parts; the caller keeps the token colors.
 */
export function footerColumns(data: FooterColumnsData, width: number): FooterColumns {
  const cost = data.costUsd === null ? undefined : `US$ ${data.costUsd.toFixed(6)}`;
  const candidates: Array<Pick<FooterColumns, "cost" | "budget">> = [
    { ...(cost === undefined ? {} : { cost }), ...(data.budget === undefined ? {} : { budget: data.budget }) },
    { ...(data.budget === undefined ? {} : { budget: data.budget }) },
    {},
  ];
  for (const candidate of candidates) {
    const right = [candidate.cost, candidate.budget, data.mode]
      .filter((part): part is string => part !== undefined)
      .join(FOOTER_SEPARATOR);
    const available = width - right.length - 1 - data.model.length - FOOTER_SEPARATOR.length;
    if (available >= MIN_PLACE) {
      return { model: data.model, place: truncateLine(data.place, available), ...candidate, mode: data.mode };
    }
  }
  return {
    model: truncateLine(data.model, Math.max(1, width - data.mode.length - 1)),
    place: "",
    mode: data.mode,
  };
}
