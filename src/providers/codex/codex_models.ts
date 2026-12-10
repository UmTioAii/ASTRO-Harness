/**
 * Codex offers (#601); model facts live in `src/models/catalog.ts`.
 * #754 added the seven models confirmed for the ChatGPT-login OAuth path on
 * 2026-12-01 and kept `gpt-5.5` last as deprecated: the OAuth path retired it
 * on 2026-10-14 (API-key only). The wizard/setup picks the first offer, so the
 * retired model is never the default.
 */
import type { ProviderModel } from "../seed";

export const CODEX_MODELS: readonly ProviderModel[] = [
  {
    ref: "gpt-6.2-astra",
    // Above 272K input tokens the OAuth path bills $16/$60; PriceConfig has no
    // range field, so the card carries the base price and this note.
    callMethod: "responses",
    price: { inputPerM: 8, outputPerM: 40, fonte: "https://learn.chatgpt.com/codex/pricing", verificado: true },
    free: false,
  },
  {
    ref: "gpt-6.2-sol",
    callMethod: "responses",
    price: { inputPerM: 2, outputPerM: 10, fonte: "https://learn.chatgpt.com/codex/pricing", verificado: true },
    free: false,
  },
  {
    ref: "gpt-6-astra",
    callMethod: "responses",
    price: { inputPerM: 10, outputPerM: 50, fonte: "https://learn.chatgpt.com/codex/pricing", verificado: true },
    free: false,
  },
  {
    ref: "gpt-6.1-sol",
    callMethod: "responses",
    price: { inputPerM: 2, outputPerM: 10, fonte: "https://learn.chatgpt.com/codex/pricing", verificado: true },
    free: false,
  },
  {
    ref: "gpt-6.1-terra",
    callMethod: "responses",
    price: { inputPerM: 1, outputPerM: 5, fonte: "https://learn.chatgpt.com/codex/pricing", verificado: true },
    free: false,
  },
  {
    ref: "gpt-6-sol",
    callMethod: "responses",
    price: { inputPerM: 2, outputPerM: 10, fonte: "https://learn.chatgpt.com/codex/pricing", verificado: true },
    free: false,
  },
  {
    ref: "gpt-6-luna",
    callMethod: "responses",
    price: { inputPerM: 0.1, outputPerM: 0.5, fonte: "https://learn.chatgpt.com/codex/pricing", verificado: true },
    free: false,
  },
  {
    ref: "gpt-5.5",
    // Retired from the OAuth path on 2026-10-14 (API-key only); ADR-0028/PL-2
    // fail an inactive reference before the request instead of falling back.
    callMethod: "responses",
    status: "deprecated",
    price: { inputPerM: 5, outputPerM: 30, fonte: "https://learn.chatgpt.com/codex/pricing", verificado: true },
    free: false,
  },
];
