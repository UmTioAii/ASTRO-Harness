/**
 * Codex offers (#601); model facts live in `src/models/catalog.ts`.
 * #754 added the seven models confirmed for the ChatGPT-login OAuth path on
 * 2026-12-01 and kept `gpt-5.5` last as deprecated: the OAuth path retired it
 * on 2026-10-14 (API-key only). The wizard/setup picks the first offer, so the
 * retired model is never the default.
 */
import type { CallConfig, EffortLevel } from "../../call-profile";
import type { ProviderModel } from "../seed";

/** ASTRO lvl 0..4 → Codex wire labels; `ultra` is a delegation mode, not a wire value (#754). */
export const CODEX_EFFORT_MAP: Record<EffortLevel, string> = {
  "0": "low",
  "1": "medium",
  "2": "high",
  "3": "xhigh",
  "4": "max",
};

/**
 * Wire call profile shared by every Codex OAuth offer. The allowed levels are
 * narrowed per model from the catalog facts at composition time, so a model that
 * stops at `xhigh` never receives `max`.
 */
const CODEX_CALL: CallConfig = { effort: { param: "reasoning.effort", map: CODEX_EFFORT_MAP } };

export const CODEX_MODELS: readonly ProviderModel[] = [
  {
    ref: "gpt-6.2-astra",
    // Above 272K input tokens the OAuth path bills $16/$60; PriceConfig has no
    // range field, so the card carries the base price and this note.
    callMethod: "responses",
    call: CODEX_CALL,
    price: { inputPerM: 8, outputPerM: 40, fonte: "https://learn.chatgpt.com/codex/pricing", verificado: true },
    free: false,
  },
  {
    ref: "gpt-6.2-sol",
    callMethod: "responses",
    call: CODEX_CALL,
    price: { inputPerM: 2, outputPerM: 10, fonte: "https://learn.chatgpt.com/codex/pricing", verificado: true },
    free: false,
  },
  {
    ref: "gpt-6-astra",
    callMethod: "responses",
    call: CODEX_CALL,
    price: { inputPerM: 10, outputPerM: 50, fonte: "https://learn.chatgpt.com/codex/pricing", verificado: true },
    free: false,
  },
  {
    ref: "gpt-6.1-sol",
    callMethod: "responses",
    call: CODEX_CALL,
    price: { inputPerM: 2, outputPerM: 10, fonte: "https://learn.chatgpt.com/codex/pricing", verificado: true },
    free: false,
  },
  {
    ref: "gpt-6.1-terra",
    callMethod: "responses",
    call: CODEX_CALL,
    price: { inputPerM: 1, outputPerM: 5, fonte: "https://learn.chatgpt.com/codex/pricing", verificado: true },
    free: false,
  },
  {
    ref: "gpt-6-sol",
    callMethod: "responses",
    call: CODEX_CALL,
    price: { inputPerM: 2, outputPerM: 10, fonte: "https://learn.chatgpt.com/codex/pricing", verificado: true },
    free: false,
  },
  {
    ref: "gpt-6-luna",
    callMethod: "responses",
    call: CODEX_CALL,
    price: { inputPerM: 0.1, outputPerM: 0.5, fonte: "https://learn.chatgpt.com/codex/pricing", verificado: true },
    free: false,
  },
  {
    ref: "gpt-5.5",
    // Retired from the OAuth path on 2026-10-14 (API-key only); ADR-0028/PL-2
    // fail an inactive reference before the request instead of falling back.
    callMethod: "responses",
    call: CODEX_CALL,
    status: "deprecated",
    retiredAt: "2026-10-14",
    replacement: "gpt-6.2-astra",
    price: { inputPerM: 5, outputPerM: 30, fonte: "https://learn.chatgpt.com/codex/pricing", verificado: true },
    free: false,
  },
];
