/**
 * Provider model discovery (#921): read the model ids a configured provider
 * exposes without requiring them in `models[]`. The credential only travels in
 * the request header; it never reaches a result, log or error (I-03). Every
 * failure is a typed code, so no raw provider body or error message escapes.
 */
import { CODEX_MODELS } from "./codex/codex_models";
import type { FetchLike } from "./types";

export type DiscoveryError = "discovery_unavailable" | "discovery_timeout" | "discovery_invalid";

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
  source: "network" | "cache" | "catalog";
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
 * Reads `data[]` (OpenAI-compatible) or `models[]` (OpenRouter-style), keeps the
 * first occurrence of each id, caps the list and sorts it for a stable picker.
 */
function parseModels(payload: unknown): DiscoveredModel[] | undefined {
  if (!isRecord(payload)) return undefined;
  const raw = Array.isArray(payload.data) ? payload.data : Array.isArray(payload.models) ? payload.models : undefined;
  if (raw === undefined) return undefined;
  const models: DiscoveredModel[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isRecord(item) || typeof item.id !== "string" || !MODEL_ID.test(item.id) || seen.has(item.id)) continue;
    seen.add(item.id);
    const context = positiveInteger(item.context_length) ?? positiveInteger(item.context);
    models.push({ id: item.id, ...(context === undefined ? {} : { context }) });
    if (models.length >= MAX_MODELS) break;
  }
  return models.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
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
    return { provider, models: [], source: "network", error: "discovery_invalid" };
  }

  const baseUrl = config.baseUrl?.replace(/\/+$/, "");
  if (baseUrl === undefined || baseUrl.length === 0) {
    return { provider, models: [], source: "network", error: "discovery_invalid" };
  }

  const cacheKey = `${provider}|${baseUrl}`;
  const now = options.now?.() ?? Date.now();
  const cached = CACHE.get(cacheKey);
  if (cached !== undefined && now - cached.at < (options.ttlMs ?? DISCOVERY_TTL_MS)) {
    return { provider, models: copyModels(cached.models), source: "cache" };
  }

  const headers = new Headers(config.headers ?? {});
  headers.set("accept", "application/json");
  if (options.apiKey !== undefined && options.apiKey.length > 0) {
    headers.set("authorization", `Bearer ${options.apiKey}`);
  }

  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? DISCOVERY_TIMEOUT_MS;
  const controller = new AbortController();
  // The race below settles even when a custom fetch ignores the signal; the
  // timer covers the whole exchange, body included, so a hung body also fails.
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(new Error("discovery_timeout"));
    }, Math.max(0, timeoutMs));
  });

  try {
    let response: Response;
    try {
      response = await Promise.race([
        fetchFn(`${baseUrl}/models`, {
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

    if (!response.ok) return { provider, models: [], source: "network", error: "discovery_unavailable" };

    let payload: unknown;
    try {
      payload = await Promise.race([response.json(), deadline]);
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

    CACHE.set(cacheKey, { at: now, models });
    return { provider, models: copyModels(models), source: "network" };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
