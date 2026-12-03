/**
 * Terms of use (#479): short versioned text, accepted once per version and
 * recorded in `$ASTRO_HOME/state.json`. No network: the text lives in code.
 */
import { createInterface } from "node:readline";
import { statePath } from "./astro-home";
import { loadHomeState, saveHomeState, type TermsAcceptance } from "./home-state";
import { shellConsentReport } from "./shell-consent";

export type { TermsAcceptance };

/** Version of the text; raising this number makes the next interactive session ask again. */
export const TERMS_VERSION = "2";

/** The five lines shown on the first run. Single source of the text (the owning doc is `docs/terms.md`). */
export const TERMS_LINES: readonly string[] = [
  "ASTRO runs on your machine; the conversation is not sent to project servers.",
  "Conversation content goes to the provider you configured and follows its policy.",
  "Tools run with the permissions you grant; review every approval.",
  "Tokens and API calls are billed by the provider, on your account.",
  "The software is provided as is, without a guarantee of results.",
];

/** One-time notice for whoever runs without an interactive terminal: it continues without recording acceptance. */
export const TERMS_UNATTENDED_NOTICE = `terms of use (version ${TERMS_VERSION}) not yet accepted; without an interactive terminal, continuing without recording acceptance — read the terms with /terms`;

/** Full text, one line per line, without numbering. */
export function termsText(): string {
  return TERMS_LINES.join("\n");
}

/** First-run question: the whole text and the Enter contract. */
export function termsPrompt(previous?: TermsAcceptance): string {
  const numbered = TERMS_LINES.map((line, index) => `  ${index + 1}. ${line}`);
  const header = previous === undefined
    ? `terms of use (version ${TERMS_VERSION}):`
    : `terms of use (version ${previous.version} → ${TERMS_VERSION}):`;
  return [
    header,
    ...numbered,
    "",
    `Enter accepts and records version ${TERMS_VERSION}; any other answer declines and exits: `,
  ].join("\n");
}

/** Only the empty line (Enter) accepts; a space, another answer and EOF (`null`) decline. */
export function termsChoice(answer: string | null | undefined): boolean {
  return answer === "";
}

/** Full text + acceptance state, for the `/terms` of the TUI and the REPL. */
export function formatTerms(record: TermsAcceptance | undefined): string {
  const status = record === undefined
    ? "not yet accepted — the first interactive run asks for Enter"
    : `accepted at ${record.acceptedAt} (version ${record.version})`;
  return termsWithStatus(status);
}

function termsWithStatus(status: string): string {
  return [`Terms of use (version ${TERMS_VERSION})`, "", termsText(), "", status].join("\n");
}

/**
 * `/terms` never throws (#591): an unreadable state becomes a warning that cites
 * only the path. The error message may carry the file content, so it is not
 * printed (I-03).
 * #599: the same report shows the shell risk consent.
 */
export function termsReport(path: string = statePath()): string {
  try {
    return `${formatTerms(loadTermsAcceptance(path))}\n\n${shellConsentReport(path)}`;
  } catch {
    return `${termsWithStatus(`unreadable global state at ${path} — could not read the acceptance; fix the file or delete the "terms" field`)}\n\n${shellConsentReport(path)}`;
  }
}

/** Accepted record, or `undefined` when there was never an acceptance. An invalid state is an error. */
export function loadTermsAcceptance(path: string = statePath()): TermsAcceptance | undefined {
  return loadHomeState(path).terms;
}

/** Saves the acceptance preserving the rest of the global state (trust and migrations). */
export function saveTermsAcceptance(record: TermsAcceptance, path: string = statePath()): void {
  const state = loadHomeState(path);
  saveHomeState({ ...state, terms: { version: record.version, acceptedAt: record.acceptedAt } }, path);
}

/** Injectable interactive channel: `true` records the acceptance, `false` declines. */
export type TermsAsk = (previous: TermsAcceptance | undefined) => boolean | Promise<boolean>;

export type TermsDecision =
  /** Current version already accepted: it does not ask. */
  | { kind: "current"; record: TermsAcceptance }
  /** Accepted now and recorded. */
  | { kind: "accepted"; record: TermsAcceptance }
  /** Declined: nothing was recorded. */
  | { kind: "declined" }
  /** No interactive channel: it continues without asking and without recording. */
  | { kind: "unattended" };

export interface EnsureTermsOptions {
  /** Path of the `state.json` (test); default `statePath()`. */
  path?: string;
  /** Absent = no interactive channel (eval/CI, piped stdin). */
  ask?: TermsAsk;
  /** Test clock; default `new Date()`. */
  now?: () => Date;
}

/**
 * Terms gate: already accepted on this version → `current`; a different version
 * (or none) asks; no interactive channel → `unattended`, recording nothing.
 * A decline never writes.
 */
export async function ensureTermsAccepted(opts: EnsureTermsOptions = {}): Promise<TermsDecision> {
  const path = opts.path ?? statePath();
  const current = loadTermsAcceptance(path);
  if (current?.version === TERMS_VERSION) return { kind: "current", record: current };
  if (opts.ask === undefined) return { kind: "unattended" };
  const accepted = await opts.ask(current);
  if (!accepted) return { kind: "declined" };
  const record: TermsAcceptance = {
    version: TERMS_VERSION,
    acceptedAt: (opts.now?.() ?? new Date()).toISOString(),
  };
  saveTermsAcceptance(record, path);
  return { kind: "accepted", record };
}

/** TTY channel of the terms; without an interactive terminal it returns `undefined` (never asks). */
export function ttyTermsAsk(): TermsAsk | undefined {
  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) return undefined;
  return async (previous) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      // EOF (Ctrl-D) declines, like any answer other than Enter.
      const answer = await new Promise<string | null>((resolve) => {
        rl.once("close", () => resolve(null));
        rl.question(termsPrompt(previous), resolve);
      });
      return termsChoice(answer);
    } finally {
      rl.close();
    }
  };
}
