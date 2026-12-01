/**
 * Sinal efetivo de uma chamada de rede (I-09): o abort do caller continua
 * cancelando, mas um timeout próprio impede que um servidor pendurado segure a
 * chamada para sempre. O timeout é classificado como `network_timeout`, não
 * como cota dura.
 *
 * O prazo tem duas fases (#475, #519): `headersMs` cobre conexão, request e
 * cabeçalhos; depois de `headers()` cada chunk recebe `chunkMs`. Separar as
 * fases evita que uma fila de prefill longa e uma resposta longa usem o mesmo
 * número. `totalMs` é o teto opcional que nunca reinicia.
 */

import type { TimeoutPhase } from "./types";

/** Espera máxima por conexão + cabeçalhos + primeiro byte. */
export const DEFAULT_PROVIDER_TIMEOUT_MS = 300_000;

/** Silêncio máximo entre chunks depois que os cabeçalhos chegaram. */
export const DEFAULT_CHUNK_TIMEOUT_MS = 900_000;

/** Espera mínima antes de retentar rede inalcançável (DNS/rota). */
export const UNREACHABLE_BACKOFF_MS = 30_000;

/** Códigos de rede inalcançável (DNS/rota): outage com piso de espera, nunca cota. */
const UNREACHABLE_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "ENETDOWN"]);

/** Código de rede inalcançável na cadeia de `cause`, quando houver. */
export function unreachableCode(error: unknown): string | undefined {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && UNREACHABLE_CODES.has(code)) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

export interface NetworkTimeouts {
  /** Conexão + request + cabeçalhos (e primeiro byte). */
  headersMs: number;
  /** Silêncio máximo entre chunks depois dos cabeçalhos. */
  chunkMs: number;
  /** Teto total opcional; nunca reinicia. */
  totalMs?: number;
}

export interface NetworkCall {
  signal: AbortSignal;
  /** O timer de inatividade próprio disparou (distinto de o caller ter cancelado). */
  timedOut(): boolean;
  /** O teto total próprio disparou; só existe quando há teto (#519). */
  totalTimedOut(): boolean;
  /**
   * Se `error` é exatamente o erro que um timer próprio disparou, diz qual fase
   * estourou: `headers`, `chunk` ou `total`. Permite classificar o timeout
   * próprio como `network_timeout` mesmo quando o caller também abortou na
   * mesma janela (#519).
   */
  ownTimeout(error: unknown): TimeoutPhase | undefined;
  /**
   * Fase do timer próprio que disparou, mesmo quando `error` não é a mesma
   * identidade (ex.: o fetch embrulha a razão). `undefined` sem timeout.
   */
  timeoutPhase(): TimeoutPhase | undefined;
  /**
   * Os cabeçalhos chegaram: troca para a fase de chunk e arma `chunkMs`.
   * Idempotente; não faz nada depois de estourar, cancelar ou `dispose()`.
   */
  headers(): void;
  /**
   * Reinicia o prazo de inatividade (#475): no stream cada chunk recebido conta
   * como atividade. Antes de `headers()` é no-op: o prazo de cabeçalhos não é
   * encurtado por atividade parcial. O teto total nunca é reiniciado (#519).
   */
  reset(): void;
  /** Cancela os timers e remove o listener do caller. */
  dispose(): void;
}

export function networkCall(caller: AbortSignal | undefined, timeouts: NetworkTimeouts): NetworkCall {
  const controller = new AbortController();
  let timedOut = false;
  let totalTimedOutFlag = false;
  let disposed = false;
  let phase: "headers" | "chunk" = "headers";
  let idleReason: unknown;
  let totalReason: unknown;

  const onCallerAbort = (): void => controller.abort(caller?.reason);
  if (caller?.aborted === true) controller.abort(caller.reason);
  else caller?.addEventListener("abort", onCallerAbort, { once: true });

  const arm = (): ReturnType<typeof setTimeout> => {
    const ms = phase === "headers" ? timeouts.headersMs : timeouts.chunkMs;
    return setTimeout(() => {
      // Caller já cancelou: o abort dele é o desfecho, não um timeout nosso.
      if (controller.signal.aborted) return;
      timedOut = true;
      idleReason = new DOMException(
        phase === "headers" ? `timeout de cabeçalhos após ${ms}ms` : `timeout de inatividade após ${ms}ms`,
        "TimeoutError",
      );
      controller.abort(idleReason);
    }, ms);
  };

  let timer = arm();

  // Teto total (#519): dispara uma vez, não é reiniciado por atividade.
  let totalTimer: ReturnType<typeof setTimeout> | undefined;
  if (timeouts.totalMs !== undefined) {
    const totalMs = timeouts.totalMs;
    totalTimer = setTimeout(() => {
      if (controller.signal.aborted) return;
      totalTimedOutFlag = true;
      totalReason = new DOMException(`timeout total após ${totalMs}ms`, "TimeoutError");
      controller.abort(totalReason);
    }, totalMs);
  }

  const stopped = (): boolean => disposed || timedOut || totalTimedOutFlag || controller.signal.aborted;

  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    totalTimedOut: () => totalTimedOutFlag,
    ownTimeout: (error) =>
      timedOut && error === idleReason
        ? phase
        : totalTimedOutFlag && error === totalReason
          ? "total"
          : undefined,
    timeoutPhase: () => (totalTimedOutFlag ? "total" : timedOut ? phase : undefined),
    headers: () => {
      if (stopped() || phase === "chunk") return;
      phase = "chunk";
      clearTimeout(timer);
      timer = arm();
    },
    reset: () => {
      if (stopped() || phase === "headers") return;
      clearTimeout(timer);
      timer = arm();
    },
    dispose: () => {
      disposed = true;
      clearTimeout(timer);
      if (totalTimer !== undefined) clearTimeout(totalTimer);
      caller?.removeEventListener("abort", onCallerAbort);
    },
  };
}
