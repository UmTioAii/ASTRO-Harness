/**
 * Fallback entre providers (C6, D-14): tenta a cadeia em ordem de prioridade
 * (menor primeiro; empate mantém a ordem declarada). Só retrya erros
 * `transient_rate_limit`/`outage`/`network_timeout`; erros duros vão direto
 * ao próximo da cadeia (inclusive `auth`: a credencial do primário pode estar
 * inválida, e é exatamente para isso que a cadeia existe; o abort de `auth` é
 * do profile-fallback, não do C6). Esgotada a cadeia, o último erro sobe. Uma
 * requisição que já emitiu token nunca troca de provider (duplicaria o texto).
 * O provider que atende é devolvido em `response.provider` — o ledger registra
 * o real, não o wrapper (I-03: mensagens de erro já vêm redigidas do adapter).
 */
import { auditCostUsd, auditDurationMs, type Auditor } from "../audit";
import { isAbortError } from "../abort";
import { AccountLockedError } from "../agent-lock";
import { CredentialChangedError, TurnCredentialGuard, credentialIdentityOf } from "./attempt";
import { markProviderFailure, markProviderSuccess } from "./health-state";
import { maxRetriesFor } from "./policy";
import { streamStarted } from "./types";
import { SwapDeniedError, type SwapApprover, type SwapRequest } from "../approval";
import { ProviderError, type CompletionRequest, type CompletionResponse, type ErrorClass, type Provider } from "./types";

/** Prioridade padrão quando o provider não declara (D-15). */
export const DEFAULT_PRIORITY = 100;

export interface FallbackChainEntry {
  name: string;
  priority: number;
  /** Credencial do provider, usada no lock de destino (A7); ausente em keyless. */
  credentialRef?: string;
  /** Quota domain of the destination; the turn guard keys captures by ref + domain (PL-3). */
  quotaDomain?: string;
  /** Conta exclusiva do provider; usada para validar o sticky do agente (A4). */
  accountRef?: string;
  /**
   * Custo da resposta quando o preço é conhecido (D-10); ausente/null mantém
   * "sem preço". O callback roda fora do caminho crítico: falha vira ausência
   * do campo, nunca derruba o completion.
   */
  costUsd?: (response: CompletionResponse) => number | null;
  /** Fábrica preguiçosa: credenciais só são resolvidas quando o provider entra na cadeia. */
  create: () => Provider;
}

export interface FallbackProviderOptions {
  providers: FallbackChainEntry[];
  /** Retries por provider além da primeira tentativa (default 2). */
  maxRetries?: number;
  /** Base do backoff linear entre retries (default 1000ms). */
  retryBackoffMs?: number;
  audit?: Auditor;
  run?: string;
  /** Profile dono da cadeia (F-31): atribui os eventos ao profile afetado. */
  profile?: string;
  /** Gate de aprovação (F-19): obrigatório no runtime; ausente = sem gate (componente interno). */
  approveSwap?: SwapApprover;
  /** Move o lock para a conta do provider de destino (A7); lança AccountLockedError se ocupada. */
  moveAccount?: (entry: FallbackChainEntry, reason: ErrorClass) => void;
  /** Conta que o agente corrente detém; valida o sticky entre agentes (A4). */
  currentAccount?: () => string | undefined;
  /** Pré-checagem de conta livre (A7) para não pedir aprovação de destino ocupado. */
  canUseAccount?: (entry: FallbackChainEntry) => boolean;
  /** Nome do agente corrente no multi-agent (atribui swap.* corretamente). */
  agentName?: () => string;
  /** Turn-scoped credential guard (PL-3); absent = a private guard for this chain. */
  credentialGuard?: TurnCredentialGuard;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Custo sanitizado do entry; callback que falha ou devolve valor inválido vira `null`. */
function entryCostUsd(entry: FallbackChainEntry, response: CompletionResponse): number | null {
  if (entry.costUsd === undefined) return null;
  try {
    return auditCostUsd(entry.costUsd(response));
  } catch {
    return null;
  }
}

export class FallbackProvider implements Provider {
  readonly #chain: FallbackChainEntry[];
  readonly #maxRetries: number;
  readonly #retryBackoffMs: number;
  readonly #audit?: Auditor;
  readonly #run?: string;
  readonly #profile?: string;
  readonly #approveSwap?: SwapApprover;
  readonly #moveAccount?: (entry: FallbackChainEntry, reason: ErrorClass) => void;
  readonly #currentAccount?: () => string | undefined;
  readonly #canUseAccount?: (entry: FallbackChainEntry) => boolean;
  readonly #agentName?: () => string;
  readonly #credentialGuard: TurnCredentialGuard;
  /** Provider que atendeu por último, por agente (não vaza entre handoffs). */
  readonly #activeByAgent = new Map<string, { provider: string; account?: string }>();

  constructor(opts: FallbackProviderOptions) {
    this.#chain = [...opts.providers].sort((a, b) => a.priority - b.priority);
    this.#maxRetries = opts.maxRetries ?? 2;
    this.#retryBackoffMs = opts.retryBackoffMs ?? 1_000;
    this.#audit = opts.audit;
    this.#run = opts.run;
    this.#profile = opts.profile;
    this.#approveSwap = opts.approveSwap;
    this.#moveAccount = opts.moveAccount;
    this.#currentAccount = opts.currentAccount;
    this.#canUseAccount = opts.canUseAccount;
    this.#agentName = opts.agentName;
    this.#credentialGuard = opts.credentialGuard ?? new TurnCredentialGuard();
  }

  async complete(req: CompletionRequest, signal?: AbortSignal): Promise<CompletionResponse> {
    let lastError: unknown;
    let previous: string | undefined;
    let previousReason: ErrorClass = "invalid_request";
    const agentKey = this.#agentName?.() ?? "";
    const sticky = this.#activeByAgent.get(agentKey);
    const stickyIndex = sticky === undefined
      ? -1
      : this.#chain.findIndex((entry) => entry.name === sticky.provider);
    const currentAccount = this.#currentAccount?.();
    const stickyEntry = stickyIndex > 0 ? this.#chain[stickyIndex] : undefined;
    const stickyMatches = stickyEntry !== undefined && sticky !== undefined &&
      (sticky.account === undefined || currentAccount === undefined || sticky.account === currentAccount);
    const chain = stickyMatches ? this.#chain.slice(stickyIndex) : this.#chain;
    for (const entry of chain) {
      if (previous === undefined && this.#currentAccount !== undefined && entry.accountRef !== undefined) {
        const current = this.#currentAccount();
        if (current !== undefined && entry.accountRef !== current) {
          throw new ProviderError("invalid_request", `agent account (${current}) differs from provider ${entry.name} (${entry.accountRef})`);
        }
      }
      if (previous !== undefined && this.#canUseAccount !== undefined && !this.#canUseAccount(entry)) {
        this.#log("provider.fallback_skipped", {
          provider: entry.name,
          reason: previousReason,
          errorClass: "account_locked",
        });
        continue;
      }
      if (previous !== undefined && this.#approveSwap !== undefined) {
        const request: SwapRequest = {
          run: this.#run ?? "",
          ...(this.#agentName === undefined ? {} : { agent: this.#agentName() }),
          from: { provider: previous, model: req.model },
          to: { provider: entry.name, model: req.model },
          reason: previousReason,
        };
        if (!(await this.#approveSwap(request))) throw new SwapDeniedError(request, "denied");
      }
      if (previous !== undefined && this.#moveAccount !== undefined) {
        try {
          this.#moveAccount(entry, previousReason);
        } catch (error) {
          if (error instanceof AccountLockedError) {
            this.#log("provider.fallback_skipped", {
              provider: entry.name,
              reason: previousReason,
              errorClass: "account_locked",
            });
            continue;
          }
          throw error;
        }
      }
      let provider: Provider;
      try {
        provider = entry.create();
      } catch (error) {
        // PL-3: a credential that changed inside the turn is terminal — it never
        // becomes `invalid_request` nor selects another destination.
        if (error instanceof CredentialChangedError) throw error;
        // Falha de fábrica (ex.: credencial ausente) não aborta a cadeia:
        // vira evento de falha e o próximo provider saudável é tentado
        lastError = error;
        this.#log("provider.failure", { provider: entry.name, errorClass: "invalid_request", attempt: 1 });
        previous = entry.name;
        previousReason = "invalid_request";
        continue;
      }
      if (entry.credentialRef !== undefined) {
        const source = credentialIdentityOf(provider);
        if (source !== undefined) {
          // PL-3: one capture per logical destination attempt, taken once before
          // the retry loop; every same-provider retry reuses this adapter. A
          // later logical call recaptures and rejects a changed credential
          // before the request.
          this.#credentialGuard.capture({
            ref: entry.credentialRef,
            quotaDomain: entry.quotaDomain ?? "default",
            read: () => source,
          });
        }
      }
      let lastClass: ErrorClass = "invalid_request";
      for (let attempt = 1; attempt <= this.#maxRetries + 1; attempt++) {
        const startedAt = Date.now();
        try {
          const response = await provider.complete(req, signal);
          const costUsd = entryCostUsd(entry, response);
          this.#log("provider.complete", {
            provider: entry.name,
            model: response.model ?? req.model,
            durationMs: auditDurationMs(startedAt),
            attempt,
            ...(costUsd === null ? {} : { costUsd }),
          });
          markProviderSuccess(entry.name);
          const servedAccount = this.#currentAccount?.();
          this.#activeByAgent.set(agentKey, {
            provider: entry.name,
            ...(servedAccount === undefined ? {} : { account: servedAccount }),
          });
          return { ...response, provider: entry.name, model: response.model ?? req.model };
        } catch (error) {
          if (isAbortError(error, signal)) throw error;
          // Negação de troca é terminal (I-08): não tenta o próximo provider
          if (error instanceof SwapDeniedError) throw error;
          // PL-3: credential_changed stays `auth` and propagates; it never
          // falls through to another destination in C6.
          if (error instanceof CredentialChangedError) throw error;
          const errorClass = error instanceof ProviderError ? error.errClass : "invalid_request";
          if (streamStarted.has(req)) {
            markProviderFailure(entry.name, errorClass);
            throw error;
          }
          lastError = error;
          lastClass = errorClass;
          this.#log("provider.failure", { provider: entry.name, errorClass, attempt });
          /**
           * C6 usa o mesmo `maxRetries` (config) para as duas classes: aqui a
           * matriz contribui apenas o bit retryable/não-retryable. Os limites
           * por classe (10/3) valem no roteador (`errorPolicy`, profile-fallback).
           * Provider que já esgotou as tentativas internas não é repetido:
           * a marca evita 3 × (1 + maxRetries) chamadas HTTP.
           */
          const cap = error instanceof ProviderError && error.retryExhausted
            ? 0
            : maxRetriesFor(errorClass, {
              maxRateLimitRetries: this.#maxRetries,
              maxOutageRetries: this.#maxRetries,
            });
          if (cap === 0 || attempt > cap) break; // próximo da cadeia
          await sleep(this.#retryBackoffMs * attempt);
        }
      }
      markProviderFailure(entry.name, lastClass);
      previous = entry.name;
      previousReason = lastClass;
    }
    throw lastError;
  }

  #log(tipo: "provider.complete" | "provider.failure" | "provider.fallback_skipped", payload: Record<string, unknown>): void {
    if (this.#audit === undefined || this.#run === undefined) return;
    this.#audit.append({
      run: this.#run,
      tipo,
      payload: this.#profile === undefined ? payload : { ...payload, profile: this.#profile },
    });
  }
}
