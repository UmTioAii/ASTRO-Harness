/**
 * Provider model discovery (#921): read the model ids a configured provider
 * exposes without requiring them in `models[]`. The credential only travels in
 * the request header; it never reaches a result, log or error (I-03). Every
 * failure is a typed code, so no raw provider body or error message escapes.
 */
import { createHash } from "node:crypto";
import { CODEX_MODELS } from "./codex/codex_models";
import type { FetchLike } from "./types";

export type DiscoveryError = "discovery_unavailable" | "discovery_timeout" | "discovery_invalid";

/** `local` means no request was made (unknown kind, missing base URL) (#931). */
export type DiscoverySource = "network" | "cache" | "catalog" | "local";

export interface DiscoveredModel {
  id: string;
  /** Context length when the provider reports it; absent means unknown. */
  context?: number;
}

export interface ProviderDiscoveryConfig {
  readonly kind: string;
  readonly baseUrl?: string;
  readonly headers?: Record<string, string>;
}

export interface DiscoveryResult {
  provider: string;
  models: DiscoveredModel[];
  source: DiscoverySource;
  error?: DiscoveryError;
}

export interface DiscoveryOptions {
  fetchFn?: FetchLike;
  apiKey?: string;
  timeoutMs?: number;
  ttlMs?: number;
  now?: () => number;
}

/** Discovery must not hold a screen open; 3 s is the user-facing ceiling. */
export const DISCOVERY_TIMEOUT_MS = 3_000;

/** A provider list changes rarely; 5 min keeps the picker fresh without polling. */
export const DISCOVERY_TTL_MS = 5 * 60_000;

const MAX_MODELS = 1_000;

/** A provider id reaches the TUI and the config (#934): no controls, bounded length. */
const MODEL_ID = /^[^\u0000-\u001f\u007f-\u009f]{1,200}$/;

const CACHE = new Map<string, { at: number; models: readonly DiscoveredModel[] }>();

/** Test hook: clears the process-local discovery cache. */
export function resetDiscoveryCache(): void {
  CACHE.clear();
}

/** Test hook: how many discovery entries the process currently holds. */
export function discoveryCacheSize(): number {
  return CACHE.size;
}

/**
 * Drops entries past their TTL before a write. Partitioning by credential means
 * a rotating token adds one key per token, so without this the map would grow for
 * the whole process lifetime (#955).
 */
function pruneCache(now: number, ttlMs: number): void {
  for (const [key, entry] of CACHE) {
    // A backward clock jump keeps the entry until it is overwritten.
    if (now >= entry.at && now - entry.at >= ttlMs) CACHE.delete(key);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error
    && (error.name === "TimeoutError" || error.name === "AbortError" || error.message === "discovery_timeout");
}

function copyModels(models: readonly DiscoveredModel[]): DiscoveredModel[] {
  return models.map((model) => ({ ...model }));
}

/**
 * `GET /models` is the only endpoint here; a base URL that already names it
 * must not become `/models/models` (#931).
 */
export function modelsEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  return trimmed.endsWith("/models") ? trimmed : `${trimmed}/models`;
}

/**
 * Identity of one cache entry (#931): the provider, the endpoint and a digest
 * of the credential and configured headers. Two profiles that differ only by
 * credential or tenant must not share an entry; the digest is one-way, so no
 * secret is stored or logged (I-03).
 */
function cacheIdentity(provider: string, endpoint: string, headers: Headers): string {
  const headerPairs = [...headers.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, value]) => `${name}:${value}`)
    .join("\n");
  return `${provider}|${endpoint}|${createHash("sha256").update(headerPairs).digest("hex")}`;
}

/**
 * Reads `data[]` (OpenAI-compatible) or `models[]` (OpenRouter-style). Dedups
 * and sorts before the cap so a provider that reports ids out of order still
 * gets a deterministic first page, and backfills `context` from a later
 * duplicate instead of dropping it (#931).
 */
function parseModels(payload: unknown): DiscoveredModel[] | undefined {
  if (!isRecord(payload)) return undefined;
  const raw = Array.isArray(payload.data) ? payload.data : Array.isArray(payload.models) ? payload.models : undefined;
  if (raw === undefined) return undefined;
  // The parsed body is already in memory; this bound keeps the map small on a
  // hostile list without changing which ids survive a normal response.
  const scanLimit = MAX_MODELS * 10;
  const byId = new Map<string, DiscoveredModel>();
  for (const item of raw) {
    if (!isRecord(item) || typeof item.id !== "string" || !MODEL_ID.test(item.id)) continue;
    const context = positiveInteger(item.context_length) ?? positiveInteger(item.context);
    const known = byId.get(item.id);
    if (known !== undefined) {
      if (known.context === undefined && context !== undefined) known.context = context;
      continue;
    }
    if (byId.size >= scanLimit) break;
    byId.set(item.id, { id: item.id, ...(context === undefined ? {} : { context }) });
  }
  return [...byId.values()]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, MAX_MODELS);
}

/**
 * Reads the JSON body under the deadline. Reading through a reader lets a body
 * timeout cancel the stream instead of leaking the socket and the reader (#931).
 */
async function readJsonBody(response: Response, deadline: Promise<never>): Promise<unknown> {
  const reader = response.body?.getReader();
  if (reader === undefined) return response.json();
  try {
    const chunks: Uint8Array[] = [];
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), deadline]);
      if (done) break;
      if (value !== undefined) chunks.push(value);
    }
    const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch (error) {
    // `cancel()` is specified to return a promise, but a synchronous throw would
    // escape the chain; defer it so any throw still lands in the catch (#955).
    await Promise.resolve().then(() => reader.cancel()).catch(() => undefined);
    throw error;
  }
}

/**
 * Discovers model ids for one provider. Codex has no public model endpoint on
 * the OAuth path, so it uses the curated list; an OpenAI-compatible provider is
 * read from `GET <baseUrl>/models`.
 */
export async function discoverProviderModels(
  provider: string,
  config: ProviderDiscoveryConfig,
  options: DiscoveryOptions = {},
): Promise<DiscoveryResult> {
  if (config.kind === "codex-oauth") {
    return { provider, models: CODEX_MODELS.map((model) => ({ id: model.ref })), source: "catalog" };
  }
  if (config.kind !== "openai-compat") {
    // A plugin kind has its own catalog/transport; it must not impersonate Codex.
    return { provider, models: [], source: "local", error: "discovery_invalid" };
  }

  const baseUrl = config.baseUrl?.replace(/\/+$/, "");
  if (baseUrl === undefined || baseUrl.length === 0) {
    return { provider, models: [], source: "local", error: "discovery_invalid" };
  }

  const endpoint = modelsEndpoint(baseUrl);
  const apiKey = options.apiKey !== undefined && options.apiKey.length > 0 ? options.apiKey : undefined;
  // `Headers` throws on an invalid name or value and echoes the offending text,
  // so header construction fails closed instead of leaking a credential (I-03).
  let headers: Headers;
  try {
    headers = new Headers(config.headers ?? {});
    headers.set("accept", "application/json");
    if (apiKey !== undefined) headers.set("authorization", `Bearer ${apiKey}`);
  } catch {
    return { provider, models: [], source: "local", error: "discovery_invalid" };
  }

  const cacheKey = cacheIdentity(provider, endpoint, headers);
  const now = options.now?.() ?? Date.now();
  const ttlMs = options.ttlMs ?? DISCOVERY_TTL_MS;
  const cached = CACHE.get(cacheKey);
  // A backward clock jump must not extend the entry past its TTL (#931).
  if (cached !== undefined && now >= cached.at && now - cached.at < ttlMs) {
    return { provider, models: copyModels(cached.models), source: "cache" };
  }

  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? DISCOVERY_TIMEOUT_MS;
  const controller = new AbortController();
  // The race below settles even when a custom fetch ignores the signal; the
  // timer covers the whole exchange, body included, so a hung body also fails.
  let timedOut = false;
  let response: Response | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(new Error("discovery_timeout"));
    }, Math.max(0, timeoutMs));
  });

  try {
    try {
      response = await Promise.race([
        fetchFn(endpoint, {
          method: "GET",
          headers,
          redirect: "error",
          signal: controller.signal,
        }),
        deadline,
      ]);
    } catch (error) {
      return {
        provider,
        models: [],
        source: "network",
        error: timedOut || isTimeout(error) ? "discovery_timeout" : "discovery_unavailable",
      };
    }

    if (!response.ok) {
      // A failed response is never read, but its body still holds the socket. A
      // custom fetch may never settle `cancel`, so the deadline bounds it (#931).
      const failedBody = response.body;
      await Promise.race([
        Promise.resolve().then(() => failedBody?.cancel()).catch(() => undefined),
        deadline,
      ]).catch(() => undefined);
      return { provider, models: [], source: "network", error: "discovery_unavailable" };
    }

    let payload: unknown;
    try {
      payload = await readJsonBody(response, deadline);
    } catch (error) {
      return {
        provider,
        models: [],
        source: "network",
        error: timedOut || isTimeout(error) ? "discovery_timeout" : "discovery_invalid",
      };
    }

    const models = parseModels(payload);
    if (models === undefined) return { provider, models: [], source: "network", error: "discovery_invalid" };

    pruneCache(now, ttlMs);
    CACHE.set(cacheKey, { at: now, models });
    return { provider, models: copyModels(models), source: "network" };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
