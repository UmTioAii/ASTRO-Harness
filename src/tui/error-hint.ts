/** Próximo passo de um erro da TUI (#480): a linha de erro nunca termina sem saída. */
import { ConfigError } from "../core/config";
import { NoProviderError } from "../providers/profiles";
import { ProviderError } from "../providers/types";
import { CompactionPausedError } from "../compaction/breaker";

/**
 * Short next-step text for the error. `undefined` when the cause is
 * unknown: better not to invent an instruction than to send the user to the
 * wrong place. Owner table: `docs/tui-layout.md`.
 */
export function errorHint(error: unknown): string | undefined {
  if (error instanceof ProviderError) {
    switch (error.errClass) {
      case "auth":
        return "check the credential with /provider";
      case "hard_quota":
        return "switch models with /model";
      case "transient_rate_limit":
        return "wait and retry; the retry already ran";
      case "network_timeout":
        return "retry; if it persists, raise providers.<name>.timeoutMs";
      case "outage":
        return "retry or switch with /model";
      case "invalid_request":
        return "adjust the request; /help lists the commands";
    }
  }
  if (error instanceof NoProviderError) return "configure with /provider";
  if (error instanceof ConfigError) return "run astro doctor";
  if (error instanceof CompactionPausedError) {
    const retrySeconds = Math.ceil(error.remainingMs / 1000);
    return `Compaction paused (3 failures, retry in ${retrySeconds}s) · /compact force to retry now`;
  }
  return undefined;
}

/** C0/C1 e marcas de direção: a mensagem não pode forjar uma linha no painel. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Linha de erro com próximo passo quando conhecido (#480). */
export function errorLine(error: unknown, message: string): string {
  const safe = message.replace(CONTROL, " ").trim();
  const hint = errorHint(error);
  return hint === undefined ? `error: ${safe}` : `error: ${safe} · ${hint}`;
}
