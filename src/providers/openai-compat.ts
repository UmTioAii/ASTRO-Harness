import { isAbortError, throwIfAborted } from "../abort";
import { applyCallToBody, isReasoningOffValue, resolveCallProfile, type AppliedCallProfile, type CallConfig } from "../call-profile";
import { attachCredentialIdentity } from "./attempt";
import { DEFAULT_CHUNK_TIMEOUT_MS, DEFAULT_PROVIDER_TIMEOUT_MS, UNREACHABLE_BACKOFF_MS, networkCall, unreachableCode, type NetworkCall } from "./network";
import { RETRYABLE_CLASSES } from "./policy";
import { redactSecrets } from "../sanitize-external";
import { isRedirectRefusal } from "../url-safety";
import type {
  ChatMessage,
  CompletionRequest,
  CompletionResponse,
  ErrorClass,
  FetchLike,
  Provider,
  ProviderAttemptObserver,
  ToolCall,
} from "./types";
import { ProviderError, streamStarted } from "./types";

interface RetryOptions {
  maxAttempts?: number;
  windowMs?: number;
}

interface OpenAICompatProviderOptions {
  baseUrl: string;
  apiKey?: string;
  headers?: Record<string, string>;
  retry?: RetryOptions;
  fetchFn?: FetchLike;
  /** Conexão, request e cabeçalhos; sem streaming, o corpo inteiro. Default `DEFAULT_PROVIDER_TIMEOUT_MS`. */
  timeoutMs?: number;
  /** Silêncio máximo entre chunks SSE, incluindo o primeiro. Default `DEFAULT_CHUNK_TIMEOUT_MS`. */
  chunkTimeoutMs?: number;
  /** Teto total opcional de uma chamada com streaming; sem default = sem teto (#519). */
  streamTimeoutMs?: number;
  /** Nome do provider na config, usado só na mensagem do timeout (#475). */
  providerName?: string;
  /** Call profile do modelo (E1-E8). */
  call?: CallConfig;
  /** Model card declares a reasoning channel (#600); absent = never expose reasoning_content. */
  reasoning?: boolean;
  /** Model card allows turning reasoning off (#755); absent = allowed. */
  reasoningOffAllowed?: boolean;
  /** Injeção de timer para testes; ausente = `setTimeout` real. */
  sleepFn?: (ms: number) => Promise<void>;
  /** Opaque vault revision of the credential when vault-backed (PL-3). */
  credentialRevision?: string;
  /** Observador de cada tentativa (audit `provider.attempt`); sem conteúdo de prompt (I-03). */
  onAttempt?: ProviderAttemptObserver;
}

const DEFAULT_MAX_ATTEMPTS = 3;
const MAX_ATTEMPTS_LIMIT = 3;
const DEFAULT_WINDOW_MS = 60_000;
/** Teto do `retry-after` do provider: um valor hostil não segura a chamada por horas. */
export const MAX_RETRY_AFTER_MS = 15 * 60_000;
export const BASE_BACKOFF_MS = 250;
const MAX_BACKOFF_MS = 10_000;
/** Fração de jitter aplicada ao backoff (0 = desligado). */
export const BACKOFF_JITTER = 0.25;
const MAX_ERROR_DETAIL_LENGTH = 300;



/** Retry-After da resposta que originou o erro, quando presente. */
const retryAfterMsByError = new WeakMap<ProviderError, number>();

interface WireToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

type WireContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

interface WireMessage {
  role: string;
  content: string | WireContentPart[];
  tool_call_id?: string;
  tool_calls?: WireToolCall[];
}

interface WireRequestBody {
  model: string;
  messages: WireMessage[];
  tools?: Array<{
    type: "function";
    function: { name: string; description: string; parameters: object };
  }>;
  stream?: boolean;
  stream_options?: { include_usage: boolean };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function truncate(text: string, maxLength: number): string {
  return text.length <= maxLength ? text : `${text.slice(0, maxLength)}…`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function toWireToolCalls(toolCalls: ToolCall[]): WireToolCall[] {
  return toolCalls.map((toolCall) => ({
    id: toolCall.id,
    type: "function",
    function: { name: toolCall.name, arguments: toolCall.arguments },
  }));
}

function toWireContent(message: ChatMessage): string | WireContentPart[] {
  if (message.images === undefined || message.images.length === 0) return message.content;
  return [
    ...(message.content === "" ? [] : [{ type: "text" as const, text: message.content }]),
    ...message.images.map((image) => ({
      type: "image_url" as const,
      image_url: { url: `data:${image.mediaType};base64,${image.dataBase64}` },
    })),
  ];
}

function toWireMessages(messages: ChatMessage[]): WireMessage[] {
  return messages.map((message) => {
    // O NIM pode devolver/usar "developer"; o protocolo OpenAI usa "system".
    const role = (message.role as string) === "developer" ? "system" : message.role;
    const wire: WireMessage = { role, content: toWireContent(message) };
    if (message.toolCallId !== undefined) wire.tool_call_id = message.toolCallId;
    if (message.toolCalls !== undefined) wire.tool_calls = toWireToolCalls(message.toolCalls);
    return wire;
  });
}

function parseToolCalls(raw: unknown): ToolCall[] {
  if (!Array.isArray(raw)) return [];

  const toolCalls: ToolCall[] = [];
  raw.forEach((entry, index) => {
    if (!isRecord(entry) || !isRecord(entry.function)) return;
    const fn = entry.function;
    const name = typeof fn.name === "string" ? fn.name : "";
    if (name.length === 0) return;

    const id =
      entry.id === undefined || entry.id === null || entry.id === ""
        ? `tool-${index}`
        : String(entry.id);
    const args = typeof fn.arguments === "string" ? fn.arguments : "";

    toolCalls.push({ id, name, arguments: args });
  });
  return toolCalls;
}

function parseCompletion(text: string, reasoningDeclared: boolean): CompletionResponse {
  let payload: unknown;
  try {
    payload = JSON.parse(text) as unknown;
  } catch {
    throw new ProviderError("outage", "provider response is not valid JSON");
  }

  if (!isRecord(payload) || !Array.isArray(payload.choices) || payload.choices.length === 0) {
    throw new ProviderError("outage", 'provider response without "choices"');
  }

  const first = payload.choices[0];
  if (!isRecord(first) || !isRecord(first.message)) {
    throw new ProviderError("outage", 'provider response without "choices[0].message"');
  }

  const message = first.message;
  const usage = isRecord(payload.usage) ? payload.usage : {};
  // Runtime-only (#600): read only when the card declares a reasoning channel.
  const reasoning = reasoningDeclared && typeof message.reasoning_content === "string"
    && message.reasoning_content !== "" ? message.reasoning_content : undefined;

  return {
    content: typeof message.content === "string" ? message.content : "",
    toolCalls: parseToolCalls(message.tool_calls),
    usage: {
      inputTokens: typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : 0,
      outputTokens: typeof usage.completion_tokens === "number" ? usage.completion_tokens : 0,
    },
    ...(reasoning === undefined ? {} : { reasoning }),
  };
}

/**
 * Classifica um frame de erro dentro do SSE (D-18): providers como NVIDIA podem
 * devolver o erro no corpo do stream com `code`; sem `code`, o texto decide.
 * Nunca devolve `hard_quota` por engano: só quota explícita conta (I-09).
 */
function classifyStreamError(error: unknown, raw: string): ErrorClass {
  const code = isRecord(error) && typeof error.code === "string" ? error.code.toLowerCase() : "";
  const byCode: Record<string, ErrorClass> = {
    insufficient_quota: "hard_quota",
    quota_exceeded: "hard_quota",
    billing_exceeded: "hard_quota",
    rate_limit_exceeded: "transient_rate_limit",
    unauthorized: "auth",
    invalid_api_key: "auth",
    forbidden: "auth",
    invalid_request: "invalid_request",
    bad_request: "invalid_request",
    model_not_found: "invalid_request",
  };
  // hasOwn: `in` casaria chaves da cadeia de protótipos ("constructor").
  if (Object.hasOwn(byCode, code)) return byCode[code]!;
  const hay = `${code} ${raw}`.toLowerCase();
  if (hay.includes("insufficient_quota") || hay.includes("quota exceeded")) return "hard_quota";
  if (hay.includes("unauthorized") || hay.includes("invalid api key")) return "auth";
  if (hay.includes("invalid request") || hay.includes("bad request")) return "invalid_request";
  return "outage";
}

function extractErrorDetail(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length === 0) return "";

  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isRecord(parsed)) {
      const error = parsed.error;
      if (isRecord(error) && typeof error.message === "string") return error.message;
      if (typeof error === "string") return error;
      if (typeof parsed.message === "string") return parsed.message;
      // NVIDIA NIM (FastAPI) responde erro como {"detail": "..."}.
      if (typeof parsed.detail === "string") return parsed.detail;
    }
  } catch {
    // Corpo não-JSON: usa o texto cru.
  }
  return trimmed;
}

export function parseRetryAfter(value: string | null): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return Math.max(0, Number(trimmed) * 1000);
  }

  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, date - Date.now());
}

export function retryDelayMs(
  attempt: number,
  retryAfterMs: number | undefined,
  maxDelayMs: number,
): number | null {
  if (maxDelayMs <= 0) return null;

  const baseMs = Math.min(BASE_BACKOFF_MS * 2 ** (attempt - 1), MAX_BACKOFF_MS);
  const jitter = 1 + (Math.random() * 2 - 1) * BACKOFF_JITTER;
  const floorMs = Math.min(retryAfterMs ?? 0, MAX_RETRY_AFTER_MS);
  const delayMs = Math.max(baseMs * jitter, floorMs);

  return delayMs > maxDelayMs ? null : delayMs;
}

/**
 * Provider para endpoints OpenAI-compatible (NVIDIA NIM, OpenRouter e afins).
 * Autentica só pelo header `Authorization`, classifica falhas e faz retry
 * limitado apenas para erros transitórios/outage.
 */
export class OpenAICompatProvider implements Provider {
  private readonly url: string;
  private readonly apiKey: string;
  private readonly headers: Headers;
  private readonly maxAttempts: number;
  private readonly windowMs: number;
  private readonly fetchFn: FetchLike;
  private readonly call: CallConfig | undefined;
  private readonly reasoningDeclared: boolean;
  private readonly reasoningOffAllowed: boolean;
  private readonly timeoutMs: number;
  private readonly chunkTimeoutMs: number;
  private readonly streamTimeoutMs: number | undefined;
  private readonly providerName: string | undefined;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly onAttempt: ProviderAttemptObserver | undefined;

  constructor(opts: OpenAICompatProviderOptions) {
    this.url = `${opts.baseUrl.replace(/\/+$/, "")}/chat/completions`;
    this.apiKey = opts.apiKey ?? "";
    this.fetchFn = opts.fetchFn ?? fetch;
    this.call = opts.call;
    this.reasoningDeclared = opts.reasoning === true;
    this.reasoningOffAllowed = opts.reasoningOffAllowed !== false;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS;
    this.chunkTimeoutMs = opts.chunkTimeoutMs ?? DEFAULT_CHUNK_TIMEOUT_MS;
    this.streamTimeoutMs = opts.streamTimeoutMs;
    this.providerName = opts.providerName;
    this.sleepFn = opts.sleepFn ?? sleep;
    this.onAttempt = opts.onAttempt;

    const headers = new Headers();
    for (const [name, value] of Object.entries(opts.headers ?? {})) {
      headers.set(name, value);
    }
    headers.set("content-type", "application/json");
    if (this.apiKey.length > 0) headers.set("authorization", `Bearer ${this.apiKey}`);
    this.headers = headers;

    const maxAttempts = opts.retry?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.maxAttempts = Number.isFinite(maxAttempts)
      ? Math.min(MAX_ATTEMPTS_LIMIT, Math.max(1, Math.trunc(maxAttempts)))
      : DEFAULT_MAX_ATTEMPTS;

    const windowMs = opts.retry?.windowMs ?? DEFAULT_WINDOW_MS;
    this.windowMs = Number.isFinite(windowMs) ? Math.max(0, windowMs) : DEFAULT_WINDOW_MS;

    // PL-3: the constructor freezes URL/headers/key as the attempt capture; the
    // wrapper reads it back through the private identity channel for the turn guard.
    attachCredentialIdentity(this, {
      value: this.apiKey,
      ...(opts.credentialRevision === undefined ? {} : { revision: opts.credentialRevision }),
    });
  }

  async complete(req: CompletionRequest, signal?: AbortSignal): Promise<CompletionResponse> {
    for (let attempt = 1; ; attempt++) {
      const attemptStartedAt = Date.now();
      try {
        const response = await this.request(req, signal);
        this.onAttempt?.({ attempt, durationMs: Date.now() - attemptStartedAt, outcome: "ok" });
        return response;
      } catch (error) {
        if (!(error instanceof ProviderError)) throw error;
        this.onAttempt?.({
          attempt,
          durationMs: Date.now() - attemptStartedAt,
          outcome: "error",
          errorClass: error.errClass,
          ...(error.phase === undefined ? {} : { phase: error.phase }),
        });
        // Já emitimos token: repetir duplicaria o texto no painel.
        if (streamStarted.has(req)) throw error;
        const retryable = RETRYABLE_CLASSES.has(error.errClass);
        if (!retryable || attempt >= this.maxAttempts) {
          // A camada de fallback não repete a chamada: o provider já esgotou as
          // tentativas internas (sem isso seriam 3 × (1 + maxRetries) chamadas).
          if (retryable) error.retryExhausted = true;
          throw error;
        }

        // A janela limita a espera entre tentativas, não a duração de uma
        // tentativa: um timeout de 300s não pode matar o retry seguinte.
        const floorMs = Math.max(retryAfterMsByError.get(error) ?? 0, error.retryFloorMs ?? 0);
        const delayMs = retryDelayMs(attempt, floorMs, this.windowMs);
        if (delayMs === null) {
          error.retryExhausted = true;
          throw error;
        }

        await this.sleepFn(delayMs);
        // O backoff não é abortável: sem esta checagem o cancelamento só seria
        // visto na próxima tentativa, até 10s depois (#717 review).
        throwIfAborted(signal);
      }
    }
  }

  private async request(req: CompletionRequest, signal?: AbortSignal): Promise<CompletionResponse> {
    const { body, call } = this.bodyFor(req);
    // Timeout próprio por tentativa: um servidor pendurado não segura o run (I-09).
    // `headersMs` cobre conexão, request, cabeçalhos e a resposta inteira quando não
    // há streaming; com SSE, `headers()` troca a fase depois dos cabeçalhos e cada
    // chunk reinicia `chunkMs` (#475). O teto opcional `streamTimeoutMs` nunca reinicia (#519).
    const wantsStream = req.onToken !== undefined || req.onReasoningDelta !== undefined || req.onAnswerDelta !== undefined;
    const net = networkCall(signal, {
      headersMs: this.timeoutMs,
      chunkMs: this.chunkTimeoutMs,
      ...(wantsStream && this.streamTimeoutMs !== undefined ? { totalMs: this.streamTimeoutMs } : {}),
    });
    let headersArrived = false;
    try {
      let response: Response;
      try {
        response = await this.fetchFn(this.url, {
          method: "POST",
          headers: this.headers,
          body: JSON.stringify(body),
          redirect: "error", // 307/308 não leva o Bearer da chave a outro host (I-03)
          signal: net.signal,
        });
      } catch (error) {
        throw this.networkError(error, signal, net, "network failure calling the provider");
      }
      headersArrived = true;

      if (!response.ok) {
        let text = "";
        try {
          text = await response.text();
        } catch (error) {
          // Timeout próprio durante a leitura do corpo de erro vira network_timeout
          // (como no codex); abort do caller segue cru; resto cai no status (#735).
          const phase = net.ownTimeout(error) ?? net.timeoutPhase();
          if (phase !== undefined) {
            throw this.networkError(error, signal, net, "failed to read the provider error response", response.status, true);
          }
          if (isAbortError(error, signal)) throw error;
          // corpo de erro ilegível: mensagem usa só o status
        }
        throw this.errorFromResponse(response, text);
      }

      const sse = (response.headers.get("content-type") ?? "").toLowerCase().includes("text/event-stream");
      if (wantsStream && sse) {
        // Só aqui o silêncio medido passa a ser entre chunks: sem SSE a resposta
        // inteira continua sob `timeoutMs`, como antes (#717).
        net.headers();
        try {
          const streamed = await this.streamResponse(req, response, req.onToken, net);
          return { ...streamed, call };
        } catch (error) {
          // Erros já classificados do stream (ex.: frame de erro, corpo vazio) seguem como estão.
          if (error instanceof ProviderError) throw error;
          throw this.networkError(error, signal, net, "failed to read the provider stream");
        }
      }

      let text: string;
      try {
        text = await response.text();
      } catch (error) {
        throw this.networkError(error, signal, net, "failed to read the provider response", response.status, headersArrived);
      }

      return { ...parseCompletion(text, this.reasoningDeclared), call };
    } finally {
      net.dispose();
    }
  }

  /**
   * Classifica falha de rede: cancelamento do run, timeout próprio ou outage (I-09).
   * A fase vem do timer que disparou — cabeçalhos, chunk ou teto total —, então a
   * mensagem nomeia o prazo e o knob certos, sem inferir pelo número de chunks.
   */
  private networkError(
    error: unknown,
    caller: AbortSignal | undefined,
    net: NetworkCall,
    label: string,
    status?: number,
    headersArrived = false,
  ): unknown {
    // O timer próprio que disparou vence sobre o abort do caller: um AbortError
    // embrulhado pelo runtime não pode virar cancelamento (#519, review B).
    const phase = net.ownTimeout(error) ?? net.timeoutPhase();
    if (phase === undefined && isAbortError(error, caller)) return error;
    if (phase === undefined && isRedirectRefusal(error)) {
      return new ProviderError(
        "invalid_request",
        `${label}: redirect refused; configure a final URL (without redirect) in baseUrl`,
        status,
      );
    }
    if (phase !== undefined) {
      const name = this.providerName ?? "<name>";
      const limit = phase === "total"
        ? `stream lasted longer than ${this.streamTimeoutMs}ms (total stream timeout)`
        : phase === "headers"
          ? headersArrived
            ? `incomplete response after ${this.timeoutMs}ms (total call timeout)`
            : `no response after ${this.timeoutMs}ms (headers timeout)`
          : `stalled for ${this.chunkTimeoutMs}ms (idle timeout)`;
      const hint = phase === "total"
        ? `adjust providers.${name}.streamTimeoutMs`
        : phase === "headers"
          ? `increase providers.${name}.timeoutMs or reduce the request (/compact)`
          : `adjust providers.${name}.chunkTimeoutMs or reduce the request (/compact)`;
      const timeoutError = new ProviderError("network_timeout", `${label}: ${limit}; ${hint}`, status);
      timeoutError.phase = phase;
      return timeoutError;
    }
    const unreachable = unreachableCode(error);
    if (unreachable !== undefined) {
      const networkFailure = new ProviderError(
        "outage",
        `${label}: network unreachable (${unreachable}); check DNS and connectivity`,
        status,
      );
      networkFailure.retryFloorMs = UNREACHABLE_BACKOFF_MS;
      return networkFailure;
    }
    return new ProviderError("outage", `${label}: ${this.describe(error)}`, status);
  }

  /**
   * Lê SSE (`data: {...}`) e entrega cada delta; devolve a resposta consolidada.
   * Cada chunk recebido reinicia o prazo do `net`: o timeout do stream mede
   * inatividade, não a duração total (#475).
   */
  private async streamResponse(
    req: CompletionRequest,
    response: Response,
    onToken: ((text: string) => void) | undefined,
    net: NetworkCall,
  ): Promise<CompletionResponse> {
    if (response.body === null) {
      throw new ProviderError("outage", "response without a body for streaming", response.status);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const calls = new Map<number, { id: string; name: string; arguments: string }>();
    let buffer = "";
    let content = "";
    let reasoning = "";
    let frames = 0;
    let anonymousToolCalls = 0;
    let usage = { inputTokens: 0, outputTokens: 0 };

    const consume = (chunk: string): void => {
      for (const line of chunk.split("\n")) {
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (data === "" || data === "[DONE]") continue;
        let payload: {
          choices?: Array<{
            delta?: {
              content?: string | null;
              reasoning_content?: string | null;
              tool_calls?: Array<{
                index?: number;
                id?: string;
                function?: { name?: string; arguments?: string };
              }>;
            };
          }>;
          usage?: { prompt_tokens?: number; completion_tokens?: number };
          error?: unknown;
        };
        try {
          payload = JSON.parse(data) as typeof payload;
        } catch {
          throw new ProviderError("outage", "invalid provider stream");
        }
        frames += 1;
        if (payload.error !== undefined) {
          const raw =
            typeof payload.error === "object" && payload.error !== null && "message" in payload.error
              ? String((payload.error as { message?: unknown }).message ?? "")
              : "reported error";
          const detail = truncate(redactSecrets(this.redact(raw)), MAX_ERROR_DETAIL_LENGTH);
          throw new ProviderError(classifyStreamError(payload.error, raw), `provider stream: ${detail}`);
        }
        const delta = payload.choices?.[0]?.delta;
        // Reasoning never reaches `onToken` (#679): it streams through its own live sink.
        if (this.reasoningDeclared && typeof delta?.reasoning_content === "string") {
          reasoning += delta.reasoning_content;
          req.onReasoningDelta?.(delta.reasoning_content);
        }
        if (typeof delta?.content === "string" && delta.content !== "") {
          content += delta.content;
          streamStarted.add(req);
          onToken?.(delta.content);
          // Live answer channel (#729): same chunk, second consumer. Neither call sees the
          // other's state, and the turn stream sanitizes before it emits.
          req.onAnswerDelta?.(delta.content);
        }
        for (const call of delta?.tool_calls ?? []) {
          // Prioriza o id; sem id, index; sem ambos, ordem de chegada (ou a única call aberta).
          const byId = call.id !== undefined && call.id !== ""
            ? [...calls.entries()].find(([, value]) => value.id === call.id)?.[0]
            : undefined;
          let key: number;
          if (byId !== undefined) {
            key = byId;
          } else if (call.index !== undefined) {
            key = call.index;
          } else if (calls.size === 1 && (call.id === undefined || [...calls.values()][0]!.id === "")) {
            key = [...calls.keys()][0]!;
          } else {
            while (calls.has(anonymousToolCalls)) anonymousToolCalls++;
            key = anonymousToolCalls;
          }
          const current = calls.get(key) ?? { id: "", name: "", arguments: "" };
          if (call.id !== undefined && call.id !== "") current.id = call.id;
          if (call.function?.name !== undefined) current.name += call.function.name;
          if (call.function?.arguments !== undefined) current.arguments += call.function.arguments;
          calls.set(key, current);
        }
        if (payload.usage !== undefined) {
          usage = {
            inputTokens: payload.usage.prompt_tokens ?? usage.inputTokens,
            outputTokens: payload.usage.completion_tokens ?? usage.outputTokens,
          };
        }
      }
    };

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      net.reset();
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
      for (;;) {
        const end = buffer.indexOf("\n\n");
        if (end < 0) break;
        consume(buffer.slice(0, end));
        buffer = buffer.slice(end + 2);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim() !== "") consume(buffer);
    if (frames === 0) throw new ProviderError("outage", "empty streaming response");

    const toolCalls = [...calls.entries()].map(([key, call]) => ({
      ...call,
      id: call.id === "" ? `call_${String(key)}` : call.id,
    }));
    return {
      content,
      toolCalls: toolCalls.filter((call) => call.name !== ""),
      usage,
      ...(reasoning === "" ? {} : { reasoning }),
    };
  }

  /**
   * A card that never turns reasoning off rejects the resolved off channel
   * before the wire (#755): the toggle (`thinking: "off"`) and the wire value
   * `none` (`effort.map` or `thinking.on`/`off`).
   */
  private assertReasoningOffAllowed(req: CompletionRequest): void {
    if (this.reasoningOffAllowed) return;
    const applied = resolveCallProfile(this.call, req.call);
    const toggleOff = this.call?.thinking?.mode === "toggle" && req.call?.thinking === "off";
    const wireOff = isReasoningOffValue(applied.effort) || isReasoningOffValue(applied.thinking);
    if (!toggleOff && !wireOff) return;
    throw new ProviderError(
      "invalid_request",
      `model "${req.model}" cannot be used with reasoning disabled (it rejects none)`,
    );
  }

  private bodyFor(req: CompletionRequest): { body: WireRequestBody; call: AppliedCallProfile } {
    this.assertReasoningOffAllowed(req);
    const body: WireRequestBody = {
      model: req.model,
      messages: toWireMessages(req.messages),
    };
    if (req.tools !== undefined && req.tools.length > 0) {
      body.tools = req.tools.map((tool) => ({
        type: "function",
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
      }));
    }
    if (req.onToken !== undefined || req.onReasoningDelta !== undefined || req.onAnswerDelta !== undefined) {
      body.stream = true;
      body.stream_options = { include_usage: true };
    }
    const call = applyCallToBody(body as unknown as Record<string, unknown>, this.call, req.call);
    return { body, call };
  }

  private errorFromResponse(response: Response, text: string): ProviderError {
    const status = response.status;
    let errClass: ErrorClass;

    if (status === 429) {
      errClass = text.toLowerCase().includes("insufficient_quota")
        ? "hard_quota"
        : "transient_rate_limit";
    } else if (status === 402) {
      // Pagamento/cota insuficiente: nunca é transient (I-09).
      errClass = "hard_quota";
    } else if (status === 401 || status === 403) {
      errClass = "auth";
    } else if (status === 408 || status === 425) {
      // Timeout do servidor / too early: indisponibilidade transitória, nunca cota.
      errClass = "network_timeout";
    } else if (status === 400 || status === 404 || status === 422) {
      errClass = "invalid_request";
    } else if (status >= 500) {
      errClass = "outage";
    } else if (status >= 400) {
      errClass = "invalid_request";
    } else {
      errClass = "outage";
    }

    const detail = truncate(redactSecrets(this.redact(extractErrorDetail(text))), MAX_ERROR_DETAIL_LENGTH);
    const message =
      `provider responded HTTP ${status} (${errClass})` + (detail.length > 0 ? `: ${detail}` : "");
    const error = new ProviderError(errClass, message, status);

    const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
    if (retryAfterMs !== undefined) retryAfterMsByError.set(error, retryAfterMs);

    return error;
  }

  private describe(error: unknown): string {
    const detail = error instanceof Error ? error.message : String(error);
    return truncate(this.redact(detail), MAX_ERROR_DETAIL_LENGTH);
  }

  private redact(text: string): string {
    return this.apiKey.length === 0 ? text : text.split(this.apiKey).join("[REDACTED]");
  }
}
