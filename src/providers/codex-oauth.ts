import { isAbortError, throwIfAborted } from "../abort";
import { applyCallToBody, isReasoningOffValue, resolveCallProfile, type AppliedCallProfile, type CallConfig } from "../call-profile";
import { CredentialChangedError, TurnCredentialGuard } from "./attempt";
import type { CodexTokens } from "./codex-auth";
import { codexAccountId, readCodexAuth, refreshCodexTokens } from "./codex-auth";
import { activeCodexVaultAccounts, lookupCodexVault, rotateCodexVault, type CodexVaultGrant } from "./codex-vault";
import type { Vault } from "../vault";
import { DEFAULT_CHUNK_TIMEOUT_MS, DEFAULT_PROVIDER_TIMEOUT_MS, MAX_TIMEOUT_MS, networkCall, unreachableCode, type NetworkCall } from "./network";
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
import { ProviderError } from "./types";

interface CodexOAuthProviderOptions {
  credentialsPath: string;
  baseUrl?: string;
  headers?: Record<string, string>;
  fetchFn?: FetchLike;
  /** Conexão, request e cabeçalhos de resposta de erro; default `DEFAULT_PROVIDER_TIMEOUT_MS`. */
  timeoutMs?: number;
  /** Silêncio máximo entre chunks SSE, incluindo o primeiro; default `DEFAULT_CHUNK_TIMEOUT_MS`. */
  chunkTimeoutMs?: number;
  /** Teto total opcional do stream (o Codex sempre transmite SSE); sem default = sem teto (#519). */
  streamTimeoutMs?: number;
  /** Nome do provider na config, usado só na mensagem do timeout (#475). */
  providerName?: string;
  /** Relógio em milissegundos desde a epoch (default: `Date.now`). */
  now?: () => number;
  /** Call profile do modelo (E1–E8). */
  call?: CallConfig;
  /** Model card declares reasoning (#661); absent = never expose the summaries. */
  reasoning?: boolean;
  /** Model card allows turning reasoning off (#754); absent = allowed. */
  reasoningOffAllowed?: boolean;
  /** Turn-scoped credential guard (PL-3); absent = a private guard for this instance. */
  credentialGuard?: TurnCredentialGuard;
  /** ASTRO-owned grant (ADR-0043); the CLI file stays the read-only fallback. */
  vault?: Vault;
  /** Observador de cada tentativa (audit `provider.attempt`); sem conteúdo de prompt (I-03). */
  onAttempt?: ProviderAttemptObserver;
  /** Bounded timeout for the `usage()` call (#1001); default 3s. */
  usageTimeoutMs?: number;
}

const DEFAULT_BASE_URL = "https://chatgpt.com/backend-api/codex";
const EXPIRY_SKEW_SECONDS = 60;
const MAX_ERROR_DETAIL_LENGTH = 300;
/** `/usage` must never hang on the Codex usage call (#1001). */
const USAGE_TIMEOUT_MS = 3_000;

/** One Codex usage window (#1001): percentage used and when it resets. */
export interface CodexUsageWindow {
  usedPercent: number;
  /** ISO-8601 UTC instant of the reset (`reset_at` on the wire, unix seconds). */
  resetsAt: string;
}

/** The Codex rate-limit windows `/usage` shows (#1001): 5h and weekly. */
export interface CodexUsageLimits {
  fiveHour: CodexUsageWindow;
  weekly: CodexUsageWindow;
}
/** Codex-owned body keys: a call profile cannot add, remove or overwrite them. */
const OWNED_BODY_KEYS: ReadonlySet<string> = new Set(["store", "tool_choice", "parallel_tool_calls"]);

/** True when a configured param path targets a Codex-owned body key (`store.x` included). */
function ownsBodyKey(path: string): boolean {
  return OWNED_BODY_KEYS.has(path.split(".")[0] ?? "");
}

type ResponsesContentPart =
  | { type: "input_text"; text: string }
  | { type: "output_text"; text: string }
  | { type: "input_image"; image_url: string };

interface ResponsesMessageItem {
  type: "message";
  role: "user" | "assistant";
  content: ResponsesContentPart[];
}

interface ResponsesFunctionCallItem {
  type: "function_call";
  call_id: string;
  name: string;
  arguments: string;
}

interface ResponsesFunctionCallOutputItem {
  type: "function_call_output";
  call_id: string;
  output: string;
}

type ResponsesInputItem = ResponsesMessageItem | ResponsesFunctionCallItem | ResponsesFunctionCallOutputItem;

interface WireTool {
  type: "function";
  name: string;
  description: string;
  parameters: object;
}

interface ResponsesRequestBody {
  model: string;
  input: ResponsesInputItem[];
  instructions?: string;
  tools?: WireTool[];
  /**
   * Tool-scoped: only sent alongside `tools`, so a tool-free request gains no
   * tool-scoped key. `auto` keeps today's behavior (the model decides whether
   * to call a tool).
   */
  tool_choice?: "auto";
  /**
   * ASTRO runs tool calls strictly one at a time with no re-plan between them
   * (`core/session.ts`), so the model must not plan several calls from stale
   * context. Literal type: changing the contract requires an explicit edit.
   */
  parallel_tool_calls?: false;
  /** Required by the Codex backend: the server rejects the request without `false`. */
  store: false;
  stream: true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function truncate(text: string, maxLength: number): string {
  return text.length <= maxLength ? text : `${text.slice(0, maxLength)}…`;
}

function numberOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Maps one window of the `{base}/usage` payload; missing or malformed fields reject the window. */
function usageWindow(payload: unknown): CodexUsageWindow | undefined {
  if (!isRecord(payload)) return undefined;
  const usedPercent = typeof payload.used_percent === "number" && Number.isFinite(payload.used_percent)
    ? payload.used_percent
    : undefined;
  const resetAt = typeof payload.reset_at === "number" && Number.isFinite(payload.reset_at)
    ? payload.reset_at
    : undefined;
  if (usedPercent === undefined || resetAt === undefined) return undefined;
  return { usedPercent, resetsAt: new Date(resetAt * 1000).toISOString() };
}

/**
 * Maps the `{base}/usage` payload (#1001): `rate_limit.primary_window` is the
 * 5h window and `secondary_window` the weekly one. An unusable payload is
 * `undefined` — the caller renders `n/a`, never a half-mapped line.
 */
function parseUsagePayload(text: string): CodexUsageLimits | undefined {
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(payload) || !isRecord(payload.rate_limit)) return undefined;
  const fiveHour = usageWindow(payload.rate_limit.primary_window);
  const weekly = usageWindow(payload.rate_limit.secondary_window);
  if (fiveHour === undefined || weekly === undefined) return undefined;
  return { fiveHour, weekly };
}

/**
 * Resolves with `pending` unless `signal` aborts first: even a fetch that
 * ignores the signal loses the race when the bounded timer fires (#1001).
 */
function raceWithSignal<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  const abortReason = (): unknown => {
    const reason = (signal as AbortSignal & { reason?: unknown }).reason;
    return reason instanceof Error ? reason : new DOMException("Aborted", "AbortError");
  };
  if (signal.aborted) return Promise.reject(abortReason());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReason());
    signal.addEventListener("abort", onAbort, { once: true });
    pending.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function toInput(messages: ChatMessage[]): { instructions: string; input: ResponsesInputItem[] } {
  const instructions: string[] = [];
  const input: ResponsesInputItem[] = [];

  for (const message of messages) {
    const role = message.role as string;
    if (role === "system" || role === "developer") {
      if (message.content.length > 0) instructions.push(message.content);
      continue;
    }
    if (role === "assistant") {
      if (message.content.length > 0) {
        input.push({
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: message.content }],
        });
      }
      for (const toolCall of message.toolCalls ?? []) {
        input.push({
          type: "function_call",
          call_id: toolCall.id,
          name: toolCall.name,
          arguments: toolCall.arguments,
        });
      }
      continue;
    }
    if (role === "tool") {
      input.push({
        type: "function_call_output",
        call_id: message.toolCallId ?? "",
        output: message.content,
      });
      continue;
    }
    input.push({
      type: "message",
      role: "user",
      content: [
        ...(message.content.length === 0 ? [] : [{ type: "input_text" as const, text: message.content }]),
        ...(message.images ?? []).map((image) => ({
          type: "input_image" as const,
          image_url: `data:${image.mediaType};base64,${image.dataBase64}`,
        })),
      ],
    });
  }

  return { instructions: instructions.join("\n\n"), input };
}

function resolveCallId(
  event: Record<string, unknown>,
  callIdByItem: Map<string, string>,
  callIdByIndex: Map<number, string>,
): string | undefined {
  if (typeof event.call_id === "string" && event.call_id.length > 0) return event.call_id;

  const itemId = typeof event.item_id === "string" ? event.item_id : undefined;
  if (itemId !== undefined) {
    const mapped = callIdByItem.get(itemId);
    if (mapped !== undefined) return mapped;
  }
  if (typeof event.output_index === "number") {
    const mapped = callIdByIndex.get(event.output_index);
    if (mapped !== undefined) return mapped;
  }
  return itemId;
}

function registerFunctionCall(
  event: Record<string, unknown>,
  done: boolean,
  calls: Map<string, ToolCall>,
  callIdByItem: Map<string, string>,
  callIdByIndex: Map<number, string>,
): void {
  const item = event.item;
  if (!isRecord(item) || item.type !== "function_call") return;

  const callId = typeof item.call_id === "string" && item.call_id.length > 0 ? item.call_id : undefined;
  if (callId === undefined) return;

  const existing = calls.get(callId);
  const name = typeof item.name === "string" && item.name.length > 0 ? item.name : (existing?.name ?? "");
  const finalArguments = typeof item.arguments === "string" ? item.arguments : undefined;
  const args = done
    ? (finalArguments ?? existing?.arguments ?? "")
    : (existing?.arguments ?? finalArguments ?? "");
  calls.set(callId, { id: callId, name, arguments: args });

  if (typeof item.id === "string" && item.id.length > 0) callIdByItem.set(item.id, callId);
  if (typeof event.output_index === "number") callIdByIndex.set(event.output_index, callId);
}

function eventError(event: Record<string, unknown>): Record<string, unknown> | undefined {
  const response = isRecord(event.response) ? event.response : undefined;
  if (isRecord(event.error)) return event.error;
  if (response !== undefined && isRecord(response.error)) return response.error;
  return undefined;
}

function eventErrorMessage(event: Record<string, unknown>): string {
  const error = eventError(event);
  const message = error?.message ?? event.message;
  return typeof message === "string" && message.length > 0 ? message : "unknown error";
}

/**
 * Classifies an SSE `response.failed`/`error` frame (D-18): a known error
 * `code` decides first (compared with `Object.hasOwn`, never `in`); without
 * one, the message text decides. Anything unknown stays `outage`.
 */
function classifyStreamError(event: Record<string, unknown>): ErrorClass {
  const error = eventError(event);
  const code = error !== undefined && typeof error.code === "string" ? error.code.toLowerCase() : "";
  const byCode: Record<string, ErrorClass> = {
    insufficient_quota: "hard_quota",
    quota_exceeded: "hard_quota",
    rate_limit_exceeded: "transient_rate_limit",
    unauthorized: "auth",
    invalid_api_key: "auth",
    forbidden: "auth",
    invalid_request: "invalid_request",
    model_not_found: "invalid_request",
    context_length_exceeded: "invalid_request",
  };
  if (Object.hasOwn(byCode, code)) return byCode[code]!;
  const hay = `${code} ${eventErrorMessage(event)}`.toLowerCase();
  if (hay.includes("insufficient_quota") || hay.includes("quota exceeded")) return "hard_quota";
  if (hay.includes("rate limit")) return "transient_rate_limit";
  if (hay.includes("unauthorized") || hay.includes("invalid api key") || hay.includes("authentication")) return "auth";
  if (
    hay.includes("unknown model") || hay.includes("model not found") || hay.includes("does not exist")
    || hay.includes("context length") || hay.includes("too large") || hay.includes("maximum context")
  ) return "invalid_request";
  return "outage";
}

function classifyStatus(status: number, text: string): ErrorClass {
  if (status === 429) {
    return text.toLowerCase().includes("insufficient_quota") ? "hard_quota" : "transient_rate_limit";
  }
  if (status === 401 || status === 403) return "auth";
  if (status === 408 || status === 425) {
    // Server timeout / too early: transient unavailability, never quota (I-09).
    return "network_timeout";
  }
  if (status === 400 || status === 404 || status === 422) return "invalid_request";
  if (status >= 500) return "outage";
  // Unmapped status: the body text decides, matching the openai-compat haystack (D-18).
  const hay = text.toLowerCase();
  if (hay.includes("insufficient_quota") || hay.includes("quota exceeded")) return "hard_quota";
  if (hay.includes("unauthorized") || hay.includes("invalid api key")) return "auth";
  if (hay.includes("invalid request") || hay.includes("bad request")) return "invalid_request";
  if (status >= 400) return "invalid_request";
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
    }
  } catch {
    // Corpo não-JSON: usa o texto cru.
  }
  return trimmed;
}

/** Final reasoning summary of an `output_item.done` item (#661); absent outside a reasoning item. */
function reasoningSummary(item: unknown): string | undefined {
  if (!isRecord(item) || item.type !== "reasoning" || !Array.isArray(item.summary)) return undefined;
  const text = item.summary
    .map((part) => isRecord(part) && typeof part.text === "string" ? part.text : "")
    .filter((part) => part.length > 0)
    .join("\n\n");
  return text.length === 0 ? undefined : text;
}

function parseSse(
  text: string,
  redact: (value: string) => string,
  reasoningDeclared: boolean,
): CompletionResponse {
  let content = "";
  // #661: one accumulator per reasoning item, so interleaved items never mix and
  // a late delta after `output_item.done` cannot duplicate the final summary.
  const reasoningItems = new Map<string, { text: string; done: boolean }>();
  let usage = { inputTokens: 0, outputTokens: 0 };
  let completed = false;
  const calls = new Map<string, ToolCall>();
  const callIdByItem = new Map<string, string>();
  const callIdByIndex = new Map<number, string>();

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;

    const data = trimmed.slice("data:".length).trim();
    if (data.length === 0 || data === "[DONE]") continue;

    let event: unknown;
    try {
      event = JSON.parse(data);
    } catch {
      throw new ProviderError("outage", "invalid SSE event from the Codex provider");
    }
    if (!isRecord(event) || typeof event.type !== "string") continue;

    if (event.type === "response.output_text.delta") {
      if (typeof event.delta === "string") content += event.delta;
      continue;
    }

    // #661: the Responses transport reports reasoning as summary deltas, not
    // `reasoning_content`. Only a card that declares reasoning exposes them.
    if (reasoningDeclared && event.type === "response.reasoning_summary_text.delta") {
      const id = typeof event.item_id === "string" ? event.item_id : "";
      const item = reasoningItems.get(id) ?? { text: "", done: false };
      if (!item.done && typeof event.delta === "string") item.text += event.delta;
      reasoningItems.set(id, item);
      continue;
    }

    if (event.type === "response.output_item.added" || event.type === "response.output_item.done") {
      // The final summary is authoritative, including an empty one: it replaces
      // the deltas already seen, so the text is never counted twice or replayed.
      if (reasoningDeclared && event.type === "response.output_item.done"
        && isRecord(event.item) && event.item.type === "reasoning") {
        const summary = reasoningSummary(event.item);
        const id = typeof event.item.id === "string" ? event.item.id : "";
        const item = reasoningItems.get(id) ?? { text: "", done: false };
        item.text = summary ?? "";
        item.done = true;
        reasoningItems.set(id, item);
      }
      registerFunctionCall(event, event.type === "response.output_item.done", calls, callIdByItem, callIdByIndex);
      continue;
    }

    if (event.type === "response.function_call_arguments.delta") {
      const callId = resolveCallId(event, callIdByItem, callIdByIndex);
      if (callId !== undefined) {
        const call = calls.get(callId) ?? { id: callId, name: "", arguments: "" };
        if (typeof event.delta === "string") call.arguments += event.delta;
        calls.set(callId, call);
      }
      continue;
    }

    if (event.type === "response.function_call_arguments.done") {
      const callId = resolveCallId(event, callIdByItem, callIdByIndex);
      if (callId !== undefined && typeof event.arguments === "string") {
        const call = calls.get(callId) ?? { id: callId, name: "", arguments: "" };
        call.arguments = event.arguments;
        calls.set(callId, call);
      }
      continue;
    }

    if (event.type === "response.completed") {
      completed = true;
      const response = isRecord(event.response) ? event.response : undefined;
      const rawUsage = response !== undefined && isRecord(response.usage) ? response.usage : undefined;
      if (rawUsage !== undefined) {
        usage = {
          inputTokens: numberOrZero(rawUsage.input_tokens),
          outputTokens: numberOrZero(rawUsage.output_tokens),
        };
      }
      continue;
    }

    if (event.type === "response.failed" || event.type === "error") {
      throw new ProviderError(
        classifyStreamError(event),
        `provider Codex failed: ${truncate(redact(eventErrorMessage(event)), MAX_ERROR_DETAIL_LENGTH)}`,
      );
    }
  }

  if (!completed) {
    throw new ProviderError("outage", "Codex provider stream ended without response.completed");
  }
  const reasoning = [...reasoningItems.values()].map((item) => item.text).join("");

  return {
    content,
    toolCalls: [...calls.values()].filter((call) => call.name.length > 0),
    usage,
    ...(reasoning === "" ? {} : { reasoning }),
  };
}

/**
 * CR-6: one refresh per process. Two logical calls that start from the same expired
 * grant would otherwise both POST, and the compare-and-set would reject the loser.
 * The key carries no secret: vault path, ref, account and expiry identify the lineage
 * (the path keeps two vaults in one process apart).
 */
const REFRESH_IN_FLIGHT = new Map<string, Promise<CodexTokens>>();

/**
 * Waits for a promise that is shared with other callers without letting the caller's
 * own cancellation reach it: a cancelled turn stops waiting, the refresh keeps going
 * for the others, and the rotation is still persisted (CR-3).
 */
function waitWithoutCancelling<T>(pending: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return pending;
  if (signal.aborted) {
    const reason = (signal as AbortSignal & { reason?: unknown }).reason;
    return Promise.reject(reason instanceof Error ? reason : new DOMException("Aborted", "AbortError"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      const reason = (signal as AbortSignal & { reason?: unknown }).reason;
      reject(reason instanceof Error ? reason : new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    pending.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Provider do Codex via Responses API. Usa o grant do vault do ASTRO (ADR-0043)
 * e cai para o `auth.json` do CLI apenas como fallback somente leitura; renova em
 * memória, persiste a rotação no vault e consome o stream SSE.
 */
export class CodexOAuthProvider implements Provider {
  private readonly credentialsPath: string;
  private readonly vault: Vault | undefined;
  private readonly baseUrl: string;
  private readonly url: string;
  private readonly usageUrl: string;
  private readonly usageTimeoutMs: number;
  private readonly headers: Record<string, string>;
  private readonly fetchFn: FetchLike;
  private readonly now: () => number;
  private readonly credentialGuard: TurnCredentialGuard;
  private readonly call: CallConfig | undefined;
  private readonly timeoutMs: number;
  private readonly chunkTimeoutMs: number;
  private readonly streamTimeoutMs: number | undefined;
  private readonly providerName: string | undefined;
  private readonly reasoningDeclared: boolean;
  private readonly reasoningOffAllowed: boolean;
  private readonly onAttempt: ProviderAttemptObserver | undefined;

  constructor(opts: CodexOAuthProviderOptions) {
    this.credentialsPath = opts.credentialsPath;
    this.vault = opts.vault;
    this.baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.url = `${this.baseUrl}/responses`;
    this.usageUrl = `${this.baseUrl}/usage`;
    this.usageTimeoutMs = opts.usageTimeoutMs ?? USAGE_TIMEOUT_MS;
    this.headers = opts.headers ?? {};
    this.fetchFn = opts.fetchFn ?? fetch;
    this.now = opts.now ?? (() => Date.now());
    this.credentialGuard = opts.credentialGuard ?? new TurnCredentialGuard();
    this.call = opts.call;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS;
    this.chunkTimeoutMs = opts.chunkTimeoutMs ?? DEFAULT_CHUNK_TIMEOUT_MS;
    this.streamTimeoutMs = opts.streamTimeoutMs;
    this.providerName = opts.providerName;
    this.reasoningDeclared = opts.reasoning === true;
    this.reasoningOffAllowed = opts.reasoningOffAllowed !== false;
    this.onAttempt = opts.onAttempt;
  }

  /**
   * The credential ref the next call will use (ADR-0043, #1005): the vault entry id
   * when a grant is active, otherwise the read-only CLI file. It reads and decrypts
   * the vault entry, but no token leaves this method. `undefined` means no single
   * usable grant can be resolved (unreadable vault, more than one active grant, or
   * an unusable entry), so a caller must not claim the file was used.
   */
  credentialSourceRef(): string | undefined {
    try {
      const grant = this.vaultGrant();
      return grant === undefined ? this.credentialsPath : `vault:${grant.id}`;
    } catch {
      return undefined;
    }
  }

  async complete(req: CompletionRequest, signal?: AbortSignal): Promise<CompletionResponse> {
    const attemptStartedAt = Date.now();
    try {
      this.assertReasoningOffAllowed(req);
      const { tokens, ref, origin } = await this.validTokens(signal);
      // PL-3: recapture the account identity at every logical-call boundary; an
      // external credential change rejects before the request instead of being
      // silently adopted or ignored. The capture is keyed by the frozen ref, so
      // switching between the vault grant and the CLI file inside a turn also
      // rejects; `displayRef` only names the source in use in the error.
      this.credentialGuard.capture({
        ref: this.credentialsPath,
        displayRef: ref,
        quotaDomain: "default",
        read: () => ({ value: tokens.accessToken, accountId: tokens.accountId, origin }),
      });
      const { body, call } = this.bodyFor(req);
      // Codex sempre transmite SSE: o teto total opcional `streamTimeoutMs` também se aplica (#519).
      const net = networkCall(signal, {
        headersMs: this.timeoutMs,
        chunkMs: this.chunkTimeoutMs,
        ...(this.streamTimeoutMs === undefined ? {} : { totalMs: this.streamTimeoutMs }),
      });

      try {
        let response: Response;
        try {
          response = await this.fetchFn(this.url, {
            method: "POST",
            headers: this.headersFor(tokens),
            body: JSON.stringify(body),
            redirect: "error", // 307/308 não leva o Bearer do access token a outro host (I-03)
            signal: net.signal,
          });
        } catch (error) {
          throw this.networkError(error, signal, net, "network failure calling the Codex provider");
        }
        let text: string;
        if (response.ok) {
          // Sucesso no Codex é sempre SSE: só agora o silêncio medido é entre
          // chunks. Resposta de erro continua sob `timeoutMs` (#717).
          net.headers();
          try {
            text = await this.readBody(response, net);
          } catch (error) {
            throw this.networkError(
              error,
              signal,
              net,
              "failed to read the Codex provider response",
              response.status,
            );
          }
          const parsed = { ...parseSse(text, (value) => this.redact(value, tokens), this.reasoningDeclared), call };
          this.onAttempt?.({ attempt: 1, durationMs: Date.now() - attemptStartedAt, outcome: "ok" });
          return parsed;
        }

        try {
          text = await this.readBody(response, net);
        } catch (error) {
          throw this.networkError(
            error,
            signal,
            net,
            "failed to read the Codex provider response",
            response.status,
            true,
          );
        }
        throw this.errorFromResponse(response.status, text, tokens);
      } finally {
        net.dispose();
      }
    } catch (error) {
      if (error instanceof ProviderError) {
        this.onAttempt?.({
          attempt: 1,
          durationMs: Date.now() - attemptStartedAt,
          outcome: "error",
          errorClass: error.errClass,
          ...(error.phase === undefined ? {} : { phase: error.phase }),
        });
      }
      throw error;
    }
  }

  /**
   * `GET {base}/usage` (#1001): the Codex 5h/weekly windows for `/usage`,
   * reusing `validTokens()` + `headersFor()` (bearer + `chatgpt-account-id`).
   * Fail-soft by contract: any error, timeout, abort or unusable payload
   * returns `undefined`, so `/usage` never fails because of this call. The
   * raw body is redacted before parsing and is never logged or returned
   * (I-03); only the mapped percentages and reset instants leave this method.
   */
  async usage(signal?: AbortSignal): Promise<CodexUsageLimits | undefined> {
    // Overall bound (#1001): the usageTimeoutMs deadline covers the whole call,
    // including a token refresh before the GET — `/usage` never waits on it.
    // The caller's signal is linked into the deadline controller, not replaced.
    const controller = new AbortController();
    const onCallerAbort = () =>
      controller.abort((signal as AbortSignal & { reason?: unknown }).reason);
    if (signal !== undefined) {
      if (signal.aborted) onCallerAbort();
      else signal.addEventListener("abort", onCallerAbort, { once: true });
    }
    const deadline = setTimeout(
      () => controller.abort(new DOMException(`usage timeout after ${this.usageTimeoutMs}ms`, "TimeoutError")),
      Math.min(this.usageTimeoutMs, MAX_TIMEOUT_MS),
    );
    try {
      const { tokens } = await this.validTokens(controller.signal);
      // Non-streaming body: `headers()` is never called, so the single bounded
      // timer covers connection, request, headers and the whole body.
      const net = networkCall(controller.signal, { headersMs: this.usageTimeoutMs, chunkMs: this.usageTimeoutMs });
      try {
        const headers = this.headersFor(tokens);
        headers.set("accept", "application/json");
        const call = (async (): Promise<CodexUsageLimits | undefined> => {
          const response = await this.fetchFn(this.usageUrl, {
            method: "GET",
            headers,
            redirect: "error", // 307/308 must not carry the Bearer to another host (I-03)
            signal: net.signal,
          });
          if (!response.ok) return undefined;
          const text = await response.text();
          return parseUsagePayload(this.redact(text, tokens));
        })();
        // The race below may settle first: a late rejection must stay handled.
        void call.catch(() => {});
        return await raceWithSignal(call, net.signal);
      } finally {
        net.dispose();
      }
    } catch {
      return undefined;
    } finally {
      clearTimeout(deadline);
      signal?.removeEventListener("abort", onCallerAbort);
    }
  }

  /**
   * Lê o corpo SSE do Codex: cada chunk reinicia o prazo, então o timeout mede
   * inatividade e uma geração longa e saudável não morre no limite (#475).
   */
  private async readBody(response: Response, net: NetworkCall): Promise<string> {
    if (response.body === null) return "";
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      net.reset();
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  }

  /**
   * Classifica falha de rede: cancelamento do run, timeout próprio ou outage (I-09).
   * A fase vem do timer que disparou — cabeçalhos, chunk ou teto total —, então a
   * mensagem nomeia o prazo e o knob certos.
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
      // Sem retry interno neste adapter, o piso de 30s não tem onde ser aplicado:
      // o C6 decide a espera com `retryBackoffMs`. O class como `outage` é o que importa.
      return new ProviderError(
        "outage",
        `${label}: network unreachable (${unreachable}); check DNS and connectivity`,
        status,
      );
    }
    return new ProviderError("outage", label, status);
  }

  /**
   * ADR-0043: the ASTRO-owned grant wins; the CLI file is the read-only fallback
   * when the vault holds no Codex entry. Two active accounts are ambiguous, and a
   * present-but-unusable entry is an error: both fail closed before any network
   * call instead of silently switching the credential source.
   */
  private vaultGrant(): CodexVaultGrant | undefined {
    const vault = this.vault;
    if (vault === undefined) return undefined;
    const unreadable = (): ProviderError =>
      new ProviderError("auth", `the Codex vault at ${vault.path} is unreadable; repair or remove it`);
    let accounts: string[];
    try {
      accounts = activeCodexVaultAccounts(vault);
    } catch {
      // A corrupt vault is a credential condition, not a request error: it must
      // reach the caller as `auth` instead of a raw failure classified as invalid.
      throw unreadable();
    }
    // Ambiguity is decided before any entry is decrypted: with two grants and a
    // broken first blob, "remove one entry" is the action that applies.
    if (accounts.length > 1) {
      throw new ProviderError(
        "auth",
        `more than one active Codex OAuth grant in the vault (${accounts.length}); remove one entry from ${vault.path} before using this provider`,
      );
    }
    const first = accounts[0];
    if (first === undefined) return undefined;
    let lookup: ReturnType<typeof lookupCodexVault>;
    try {
      lookup = lookupCodexVault(vault, first);
    } catch {
      throw unreadable();
    }
    if (lookup.kind === "invalid") {
      throw new ProviderError("auth", "the Codex grant in the vault is unusable; log in again");
    }
    return lookup.kind === "grant" ? lookup.grant : undefined;
  }

  private async validTokens(
    signal?: AbortSignal,
  ): Promise<{ tokens: CodexTokens; ref: string; origin: "vault" | "file" }> {
    throwIfAborted(signal);
    // PL-3: the credential is re-read on every logical call; no token cache
    // survives between calls. The vault grant is used when present, otherwise the
    // CLI file, which stays read-only.
    const vault = this.vault;
    const grant = vault === undefined ? undefined : this.vaultGrant();
    // The ref follows the real source: an error never names a credential that was
    // not used (review #985).
    const ref = grant === undefined ? this.credentialsPath : `vault:${grant.id}`;
    const origin: "vault" | "file" = grant === undefined ? "file" : "vault";
    const tokens = grant?.tokens ?? readCodexAuth(this.credentialsPath);
    if (tokens.expiresAt - this.now() / 1000 >= EXPIRY_SKEW_SECONDS) {
      return { tokens, ref, origin };
    }
    // CR-6: join an in-flight refresh for the same lineage instead of starting a
    // second one. The shared promise is not tied to any caller's signal, so one
    // cancelled turn neither aborts the refresh nor the other waiters; a settled
    // promise leaves the map, so the next call retries.
    const key = `${vault?.path ?? ""}\0${ref}\0${tokens.accountId}\0${tokens.expiresAt}`;
    const pending = REFRESH_IN_FLIGHT.get(key);
    if (pending !== undefined) {
      return { tokens: await waitWithoutCancelling(pending, signal), ref, origin };
    }
    const run = this.refreshTokens(tokens, grant, vault, ref).finally(() => {
      REFRESH_IN_FLIGHT.delete(key);
    });
    // A waiter that cancels leaves the refresh running for the others. The catch
    // only keeps an abandoned refresh from surfacing as an unhandled rejection; the
    // entry itself leaves the map in the finally above, once the run settles.
    void run.catch(() => {});
    REFRESH_IN_FLIGHT.set(key, run);
    return { tokens: await waitWithoutCancelling(run, signal), ref, origin };
  }

  /** The single refresh path: network, account claim check, and the CR-3 CAS write. */
  private async refreshTokens(
    tokens: CodexTokens,
    grant: CodexVaultGrant | undefined,
    vault: Vault | undefined,
    ref: string,
  ): Promise<CodexTokens> {
    let refreshed = tokens;
    // The refresh has its own timeout (I-09): a hung auth endpoint must not hold the
    // run forever. At most this single refresh per logical call; `auth` is never
    // retried.
    // No caller signal reaches the shared refresh: cancelling one turn must not
    // cancel the rotation the others (and the vault) depend on. Only the internal
    // timeout can end it, which also bounds an abandoned refresh.
    const net = networkCall(undefined, { headersMs: this.timeoutMs, chunkMs: this.chunkTimeoutMs });
    try {
      refreshed = await refreshCodexTokens(refreshed, this.fetchFn, net.signal);
    } catch (error) {
      // No caller signal reaches this call: only the internal timers can abort it, so
      // a timed-out refresh is always `network_timeout`.
      const own = net.ownTimeout(error);
      if (own !== undefined || net.timedOut()) {
        throw new ProviderError(
          "network_timeout",
          `Codex credential refresh with no response after ${this.timeoutMs}ms`,
        );
      }
      throw error;
    } finally {
      net.dispose();
    }
    // The refreshed access token must keep the captured account: a conflicting
    // account claim fails as `auth` before the request (PL-3).
    const claim = codexAccountId(refreshed.accessToken);
    if (claim !== undefined && claim !== refreshed.accountId) {
      throw new CredentialChangedError(ref);
    }
    // CR-3: rotation is persisted only in the vault and only if the entry still
    // carries the revision the refresh started from. A concurrent rotation or a
    // deletion wins: failing closed avoids overwriting a newer lineage or
    // resurrecting a revoked grant. In-process duplicates never reach here: the
    // single-flight above is the only refresh path, so this CAS covers other
    // processes (CR-6).
    if (vault !== undefined && grant !== undefined) {
      let persisted: boolean;
      try {
        persisted = rotateCodexVault(vault, grant, refreshed);
      } catch {
        // A lock or write failure must not surface as a raw error classified as
        // a request problem: the credential in the vault is unchanged.
        throw new ProviderError("outage", "the rotated Codex grant could not be persisted; the credential in the vault is unchanged");
      }
      if (!persisted) {
        let current: ReturnType<typeof lookupCodexVault>;
        try {
          current = lookupCodexVault(vault, grant.tokens.accountId);
        } catch {
          // The vault became unreadable between the failed rotation and this read:
          // still a credential condition, never a raw `invalid_request`.
          throw new ProviderError("auth", `the Codex vault at ${vault.path} is unreadable; repair or remove it`);
        }
        // A newer grant exists: the next attempt reads it, so retrying is the fix.
        // A removed entry means the credential is gone: only a login restores it.
        throw new ProviderError(
          "auth",
          current.kind === "grant"
            ? "the Codex grant rotated in another process during the refresh; retry the turn"
            : "the Codex grant was removed from the vault during the refresh; log in again",
        );
      }
    }
    return refreshed;
  }

  private headersFor(tokens: CodexTokens): Headers {
    const headers = new Headers();
    for (const [name, value] of Object.entries(this.headers)) {
      headers.set(name, value);
    }
    headers.set("content-type", "application/json");
    headers.set("accept", "text/event-stream");
    headers.set("authorization", `Bearer ${tokens.accessToken}`);
    headers.set("chatgpt-account-id", tokens.accountId);
    return headers;
  }

  /**
   * A card that never turns reasoning off rejects the resolved off channel
   * before credentials/network (#754): the toggle (`thinking: "off"`) and the
   * wire value `none` (`effort.map` or `thinking.on`/`off`).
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

  private bodyFor(req: CompletionRequest): { body: ResponsesRequestBody; call: AppliedCallProfile } {
    const { instructions, input } = toInput(req.messages);
    // `store: false` is a Codex backend contract: the server answers 400
    // ("Store must be set to false") when the field is missing or true.
    const body: ResponsesRequestBody = { model: req.model, input, store: false, stream: true };

    if (instructions.length > 0) body.instructions = instructions;
    if (req.tools !== undefined && req.tools.length > 0) {
      body.tools = req.tools.map((tool) => ({
        type: "function",
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      }));
      body.tool_choice = "auto";
      body.parallel_tool_calls = false;
    }
    const call = applyCallToBody(body as unknown as Record<string, unknown>, this.call, req.call);
    // The Codex adapter owns these keys. A call profile that targets them would
    // bring back the 400 (store, tool_choice) or the stale-context hazard
    // (parallel_tool_calls), so the body values are re-asserted below. The
    // applied profile must not keep claiming a value that never reached the wire.
    // Paths are compared by root, the same way `applyCallToBody` resolves them,
    // so a nested path such as `store.x` also counts as targeting `store`.
    if (this.call?.effort !== undefined && ownsBodyKey(this.call.effort.param)) {
      delete call.effort;
      delete call.lvl;
    }
    if (this.call?.thinking !== undefined && ownsBodyKey(this.call.thinking.param)) {
      delete call.thinking;
    }
    if (call.stripped.length > 0) {
      call.stripped = call.stripped.filter((item) => !ownsBodyKey(item.name));
    }
    body.store = false;
    if (body.tools !== undefined) {
      body.tool_choice = "auto";
      body.parallel_tool_calls = false;
    } else {
      // A param path may have injected a tool-scoped key into a tool-free
      // request; the contract says those keys only travel with `tools`.
      delete body.tool_choice;
      delete body.parallel_tool_calls;
    }
    return { body, call };
  }

  private errorFromResponse(status: number, text: string, tokens: CodexTokens): ProviderError {
    const errClass = classifyStatus(status, text);
    const detail = truncate(this.redact(extractErrorDetail(text), tokens), MAX_ERROR_DETAIL_LENGTH);
    const message =
      `provider Codex responded HTTP ${status} (${errClass})` +
      (detail.length > 0 ? `: ${detail}` : "");
    return new ProviderError(errClass, message, status);
  }

  private redact(value: string, tokens: CodexTokens): string {
    let redacted = value;
    for (const secret of [tokens.accessToken, tokens.refreshToken]) {
      if (secret.length > 0) redacted = redacted.split(secret).join("[REDACTED]");
    }
    return redacted;
  }
}
