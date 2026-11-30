import { isAbortError } from "../abort";
import { applyCallToBody, type AppliedCallProfile, type CallConfig } from "../call-profile";
import { attachCredentialIdentity } from "./attempt";
import { DEFAULT_PROVIDER_TIMEOUT_MS, networkCall, type NetworkCall } from "./network";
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
  /** Timeout de rede por tentativa; default `DEFAULT_PROVIDER_TIMEOUT_MS`. */
  timeoutMs?: number;
  /** Teto total opcional de uma chamada com streaming; sem default = sem teto (#519). */
  streamTimeoutMs?: number;
  /** Nome do provider na config, usado só na mensagem do timeout (#475). */
  providerName?: string;
  /** Call profile do modelo (E1-E8). */
  call?: CallConfig;
  /** Model card declares a reasoning channel (#600); absent = never expose reasoning_content. */
  reasoning?: boolean;
  /** Injeção de timer para testes; ausente = `setTimeout` real. */
  sleepFn?: (ms: number) => Promise<void>;
  /** Opaque vault revision of the credential when vault-backed (PL-3). */
  credentialRevision?: string;
}

const DEFAULT_MAX_ATTEMPTS = 3;
const MAX_ATTEMPTS_LIMIT = 3;
const DEFAULT_WINDOW_MS = 60_000;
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
    throw new ProviderError("outage", "resposta do provider não é JSON válido");
  }

  if (!isRecord(payload) || !Array.isArray(payload.choices) || payload.choices.length === 0) {
    throw new ProviderError("outage", 'resposta do provider sem "choices"');
  }

  const first = payload.choices[0];
  if (!isRecord(first) || !isRecord(first.message)) {
    throw new ProviderError("outage", 'resposta do provider sem "choices[0].message"');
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
  remainingMs: number,
): number | null {
  if (remainingMs <= 0) return null;

  const baseMs = Math.min(BASE_BACKOFF_MS * 2 ** (attempt - 1), MAX_BACKOFF_MS);
  const jitter = 1 + (Math.random() * 2 - 1) * BACKOFF_JITTER;
  const delayMs = Math.max(baseMs * jitter, retryAfterMs ?? 0);

  return delayMs > remainingMs ? null : delayMs;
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
  private readonly timeoutMs: number;
  private readonly streamTimeoutMs: number | undefined;
  private readonly providerName: string | undefined;
  private readonly sleepFn: (ms: number) => Promise<void>;

  constructor(opts: OpenAICompatProviderOptions) {
    this.url = `${opts.baseUrl.replace(/\/+$/, "")}/chat/completions`;
    this.apiKey = opts.apiKey ?? "";
    this.fetchFn = opts.fetchFn ?? fetch;
    this.call = opts.call;
    this.reasoningDeclared = opts.reasoning === true;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS;
    this.streamTimeoutMs = opts.streamTimeoutMs;
    this.providerName = opts.providerName;
    this.sleepFn = opts.sleepFn ?? sleep;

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
    const startedAt = Date.now();

    for (let attempt = 1; ; attempt++) {
      try {
        return await this.request(req, signal);
      } catch (error) {
        if (!(error instanceof ProviderError)) throw error;
        // Já emitimos token: repetir duplicaria o texto no painel.
        if (streamStarted.has(req)) throw error;
        if (!RETRYABLE_CLASSES.has(error.errClass) || attempt >= this.maxAttempts) {
          throw error;
        }

        const remainingMs = this.windowMs - (Date.now() - startedAt);
        const delayMs = retryDelayMs(attempt, retryAfterMsByError.get(error), remainingMs);
        if (delayMs === null) throw error;

        await this.sleepFn(delayMs);
      }
    }
  }

  private async request(req: CompletionRequest, signal?: AbortSignal): Promise<CompletionResponse> {
    const { body, call } = this.bodyFor(req);
    // Timeout próprio por tentativa: um servidor pendurado não segura o run (I-09).
    // Sem streaming ele limita a chamada inteira; com streaming limita só a
    // inatividade, porque cada chunk reinicia o prazo (#475) — e o teto total
    // opcional `streamTimeoutMs` nunca é reiniciado (#519).
    const net = networkCall(signal, this.timeoutMs, req.onToken !== undefined ? this.streamTimeoutMs : undefined);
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
        throw this.networkError(error, signal, net, "falha de rede ao chamar o provider", "total");
      }

      if (!response.ok) {
        let text = "";
        try {
          text = await response.text();
        } catch {
          // corpo de erro ilegível: mensagem usa só o status
        }
        throw this.errorFromResponse(response, text);
      }

      const sse = (response.headers.get("content-type") ?? "").toLowerCase().includes("text/event-stream");
      if (req.onToken !== undefined && sse) {
        const activity = { chunks: 0 };
        try {
          const streamed = await this.streamResponse(req, response, req.onToken, net, activity);
          return { ...streamed, call };
        } catch (error) {
          // Erros já classificados do stream (ex.: frame de erro, corpo vazio) seguem como estão.
          if (error instanceof ProviderError) throw error;
          // O timeout próprio vence sobre o abort do caller na mesma janela (#519).
          const own = net.ownTimeout(error);
          if (own === undefined && isAbortError(error, signal)) throw error;
          if (own !== undefined || net.timedOut() || net.totalTimedOut()) {
            // Sem chunk recebido, o prazo que estorou é de fato o total da chamada (#519).
            const fallback = activity.chunks > 0 ? "idle" : "total";
            throw this.networkError(error, signal, net, "falha ao ler o stream do provider", fallback);
          }
          // Drop no meio do stream (reset/fechamento): indisponibilidade, nunca cota.
          throw this.networkError(error, signal, net, "falha ao ler o stream do provider", "idle");
        }
      }

      let text: string;
      try {
        text = await response.text();
      } catch (error) {
        throw this.networkError(error, signal, net, "falha ao ler a resposta do provider", "total", response.status);
      }

      return { ...parseCompletion(text, this.reasoningDeclared), call };
    } finally {
      net.dispose();
    }
  }

  /**
   * Classifica falha de rede: cancelamento do run, timeout próprio ou outage (I-09).
   * `fallback` diz qual prazo rotula o timer de inatividade quando o erro não é
   * identificável: o total da chamada ou a inatividade do stream (#475, #519).
   */
  private networkError(
    error: unknown,
    caller: AbortSignal | undefined,
    net: NetworkCall,
    label: string,
    fallback: "idle" | "total",
    status?: number,
  ): unknown {
    const own = net.ownTimeout(error);
    // O timer próprio disparou com esse erro: é network_timeout mesmo se o caller
    // também tiver abortado na mesma janela (#519).
    if (own === undefined && isAbortError(error, caller)) return error;
    if (own === undefined && isRedirectRefusal(error)) {
      return new ProviderError(
        "invalid_request",
        `${label}: redirect recusado; configure uma URL final (sem redirect) em baseUrl`,
        status,
      );
    }
    const kind: "idle" | "total" | "streamTotal" | undefined =
      own === "total" || (own === undefined && net.totalTimedOut())
        ? "streamTotal"
        : own === "idle" || net.timedOut()
          ? fallback
          : undefined;
    if (kind !== undefined) {
      const name = this.providerName ?? "<name>";
      const limit = kind === "streamTotal"
        ? `stream durou mais de ${this.streamTimeoutMs}ms (timeout total do stream)`
        : kind === "idle"
          ? `parado por ${this.timeoutMs}ms (timeout de inatividade)`
          : `sem resposta em ${this.timeoutMs}ms (timeout total da chamada)`;
      const hint = kind === "streamTotal"
        ? `ajuste providers.${name}.streamTimeoutMs`
        : `aumente providers.${name}.timeoutMs ou reduza o request`;
      return new ProviderError("network_timeout", `${label}: ${limit}; ${hint}`, status);
    }
    return new ProviderError("outage", `${label}: ${this.describe(error)}`, status);
  }

  /**
   * Lê SSE (`data: {...}`) e entrega cada delta; devolve a resposta consolidada.
   * Cada chunk recebido reinicia o prazo do `net`: o timeout do stream mede
   * inatividade, não a duração total (#475). `activity.chunks` conta os chunks
   * para rotular o timeout antes do primeiro chunk como total (#519).
   */
  private async streamResponse(
    req: CompletionRequest,
    response: Response,
    onToken: (text: string) => void,
    net: NetworkCall,
    activity: { chunks: number },
  ): Promise<CompletionResponse> {
    if (response.body === null) {
      throw new ProviderError("outage", "resposta sem corpo para streaming", response.status);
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
          throw new ProviderError("outage", "stream do provider inválido");
        }
        frames += 1;
        if (payload.error !== undefined) {
          const raw =
            typeof payload.error === "object" && payload.error !== null && "message" in payload.error
              ? String((payload.error as { message?: unknown }).message ?? "")
              : "erro reportado";
          const detail = truncate(redactSecrets(this.redact(raw)), MAX_ERROR_DETAIL_LENGTH);
          throw new ProviderError(classifyStreamError(payload.error, raw), `stream do provider: ${detail}`);
        }
        const delta = payload.choices?.[0]?.delta;
        // Reasoning never reaches `onToken`: the answer stream stays the only text sink.
        if (this.reasoningDeclared && typeof delta?.reasoning_content === "string") reasoning += delta.reasoning_content;
        if (typeof delta?.content === "string" && delta.content !== "") {
          content += delta.content;
          streamStarted.add(req);
          onToken(delta.content);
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
      activity.chunks++;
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
    if (frames === 0) throw new ProviderError("outage", "resposta de streaming vazia");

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

  private bodyFor(req: CompletionRequest): { body: WireRequestBody; call: AppliedCallProfile } {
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
    if (req.onToken !== undefined) {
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
      `provider respondeu HTTP ${status} (${errClass})` + (detail.length > 0 ? `: ${detail}` : "");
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
