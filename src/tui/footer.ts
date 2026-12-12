/** Status footer of the TUI (zone 4): only fields with a value, one line (#480, #595, #914). */
import { sanitizePromptText } from "../sanitize-external";
import { packageVersion as manifestVersion } from "../version";
import { isKittyAnnounced } from "./render-options";
import type { ThemeColors } from "./theme";
import { cellWidth, displayWidth, estimateRows } from "./viewport";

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

/** Provider segment of zone 4 (#914): same redaction rule as the model (I-03). */
export function footerProvider(provider: string): string {
  return sanitizePromptText(provider);
}

/** #914: at 100+ columns the footer is one row; below, the hint gets a row of its own. */
export const FOOTER_ONE_ROW_MIN_WIDTH = 100;

/**
 * #913/#914: the newline key the composer advertises — `shift+enter` only when the kitty
 * protocol was announced, otherwise `ctrl+j` (legacy 0x0a or kitty CSI 106;5u).
 */
export function newlineKey(kittyAnnounced = isKittyAnnounced()): string {
  return kittyAnnounced ? "shift+enter" : "ctrl+j";
}

/**
 * #914: the footer hint segment names the main commands. The newline key is the same one
 * the composer hint advertises (#913), so the footer never names a different key.
 */
export function footerHints(kittyAnnounced = isKittyAnnounced()): string {
  return `/help · ctrl+o · ctrl+t · esc · ${newlineKey(kittyAnnounced)}`;
}

/** #914: rows the footer really draws — one at 100+ columns, plus the wrapped hint row below. */
export function footerRowCount(width: number, kittyAnnounced = isKittyAnnounced()): number {
  if (width >= FOOTER_ONE_ROW_MIN_WIDTH) return 1;
  return 1 + estimateRows(footerHints(kittyAnnounced), width);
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

/** F12 (#895, #512): two-sided footer data. Left: provider+model+folder; right: cost, budget, mode. */
export interface FooterColumnsData {
  /** #914: provider identity, the first left segment before the model. */
  provider?: string;
  model: string;
  place: string;
  costUsd: number | null;
  budget?: string;
  mode: string;
}

export interface FooterColumns {
  provider?: string;
  model: string;
  place: string;
  cost?: string;
  budget?: string;
  mode: string;
  /** #914: the hint segment; on its own row below 100 columns, droppable from the single row at 100+. */
  hint?: string;
}

const FOOTER_SEPARATOR = " · ";
/** Keep at least this many columns of the folder before dropping an optional right field. */
const MIN_PLACE = 8;
const ELLIPSIS = "…";

/** Clips to terminal columns, not UTF-16 units: the ellipsis itself takes two columns. */
function truncateLine(text: string, max: number): string {
  if (max <= 0) return "";
  if (displayWidth(text) <= max) return text;
  const budget = max - displayWidth(ELLIPSIS);
  if (budget < 1) return ".";
  let used = 0;
  let out = "";
  for (const char of text) {
    const next = used + cellWidth(char);
    if (next > budget) break;
    out += char;
    used = next;
  }
  return `${out}${ELLIPSIS}`;
}

/**
 * F12 (#895, #914): fits the footer row. Labels are gone; the folder is truncated
 * with `…` and, when the width cannot hold the right side, cost then budget are
 * dropped before the mode. The provider counts toward the left side, before the
 * model. At 100+ columns the hint shares the single row and is the first segment to
 * go when the width cannot hold everything (values outrank hints); below 100 it
 * always gets its own row and never steals width from the values. Returns the
 * parts; the caller keeps the token colors.
 */
export function footerColumns(data: FooterColumnsData, width: number): FooterColumns {
  const hint = footerHints();
  const oneRow = width >= FOOTER_ONE_ROW_MIN_WIDTH;
  const cost = data.costUsd === null ? undefined : `US$ ${data.costUsd.toFixed(6)}`;
  const budget = data.budget;
  const candidates: Array<{ cost?: string; budget?: string; hint?: string }> = oneRow
    ? [
        { ...(cost === undefined ? {} : { cost }), ...(budget === undefined ? {} : { budget }), hint },
        { ...(budget === undefined ? {} : { budget }), hint },
        { ...(budget === undefined ? {} : { budget }) },
        { hint },
        {},
      ]
    : [
        { ...(cost === undefined ? {} : { cost }), ...(budget === undefined ? {} : { budget }) },
        { ...(budget === undefined ? {} : { budget }) },
        {},
      ];
  const modelWidth = displayWidth(data.model);
  const separatorWidth = displayWidth(FOOTER_SEPARATOR);
  const providerWidth = data.provider === undefined ? 0 : displayWidth(data.provider) + separatorWidth;
  for (const candidate of candidates) {
    const right = [candidate.cost, candidate.budget, candidate.hint, data.mode]
      .filter((part): part is string => part !== undefined)
      .join(FOOTER_SEPARATOR);
    const available = width - displayWidth(right) - 1 - providerWidth - modelWidth - separatorWidth;
    if (available >= MIN_PLACE) {
      return {
        ...(data.provider === undefined ? {} : { provider: data.provider }),
        model: data.model,
        place: truncateLine(data.place, available),
        ...(candidate.cost === undefined ? {} : { cost: candidate.cost }),
        ...(candidate.budget === undefined ? {} : { budget: candidate.budget }),
        mode: data.mode,
        ...(oneRow ? (candidate.hint === undefined ? {} : { hint: candidate.hint }) : { hint }),
      };
    }
  }
  const modeWidth = displayWidth(data.mode);
  const hintWidth = oneRow ? displayWidth(hint) + separatorWidth : 0;
  const reserve = modeWidth + 1 + hintWidth;
  if (reserve >= width) {
    return { model: "", place: "", mode: truncateLine(data.mode, width), ...(oneRow ? {} : { hint }) };
  }
  const leftBudget = width - reserve;
  if (providerWidth >= leftBudget) {
    return { model: truncateLine(data.model, leftBudget), place: "", mode: data.mode, ...(oneRow ? {} : { hint }) };
  }
  return {
    provider: data.provider,
    model: truncateLine(data.model, Math.max(0, leftBudget - providerWidth)),
    place: "",
    mode: data.mode,
    ...(oneRow ? {} : { hint }),
  };
}
