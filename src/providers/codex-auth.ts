import { accessSync, constants, readFileSync, statSync, type Stats } from "node:fs";
import { isAbortError, throwIfAborted } from "../abort";
import { isRedirectRefusal } from "../url-safety";
import { safeReferenceDisplay } from "./references";
import type { ErrorClass, FetchLike } from "./types";
import { ProviderError } from "./types";

/** Tokens do Codex mantidos em memória; `expiresAt` em segundos desde a epoch (claim `exp`). */
export interface CodexTokens {
  accessToken: string;
  refreshToken: string;
  accountId: string;
  expiresAt: number;
}

const TOKEN_URL = "https://auth.openai.com/oauth/token";
const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const DEFAULT_EXPIRES_IN_SECONDS = 3600;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringClaim(claims: Record<string, unknown> | undefined, name: string): string | undefined {
  const value = claims?.[name];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function numberClaim(claims: Record<string, unknown> | undefined, name: string): number | undefined {
  const value = claims?.[name];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Decodifica o payload do JWT sem validar a assinatura (só leitura de claims). */
function readClaims(token: string | undefined): Record<string, unknown> | undefined {
  if (token === undefined) return undefined;
  const payload = token.split(".")[1];
  if (payload === undefined || payload.length === 0) return undefined;

  try {
    const parsed: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Extrai `chatgpt_account_id` do claim aninhado real ou do formato plano legado. */
export function codexAccountId(token: string | undefined): string | undefined {
  const claims = readClaims(token);
  const auth = claims?.["https://api.openai.com/auth"];
  const nested = typeof auth === "object" && auth !== null && !Array.isArray(auth)
    ? stringClaim(auth as Record<string, unknown>, "chatgpt_account_id")
    : undefined;
  return nested ?? stringClaim(claims, "chatgpt_account_id");
}

/**
 * A `credentialsPath` may be absent — a vault-only install has no `~/.codex/auth.json` —
 * but a path that exists must be a regular readable file: a directory or an unreadable
 * file is rejected where it is entered instead of on the first request (#1006).
 */
export function assertCodexCredentialsPath(path: string, declared: string = path): void {
  // The declared string is what the user wrote, but only a displayable value is
  // echoed: credential paths are not displayable, same guard as `displayRef`
  // (#1011).
  const display = safeReferenceDisplay(declared);
  const shown = display === undefined ? "value suppressed" : `"${display}"`;
  let stats: Stats;
  try {
    stats = statSync(path);
  } catch (error) {
    // Missing is allowed (vault-only); any other failure means the file is unusable.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new ProviderError("auth", `credentialsPath ${shown} is not readable`);
  }
  if (!stats.isFile()) throw new ProviderError("auth", `credentialsPath ${shown} is not a regular file`);
  try {
    accessSync(path, constants.R_OK);
  } catch {
    throw new ProviderError("auth", `credentialsPath ${shown} is not readable`);
  }
}

/**
 * Lê `~/.codex/auth.json` (somente leitura) e extrai os tokens do Codex.
 * Erros citam o caminho, nunca o conteúdo do arquivo.
 */
export function readCodexAuth(path: string): CodexTokens {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    throw new ProviderError("auth", `could not read the Codex credentials (auth.json) at ${path}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ProviderError("auth", `invalid Codex credentials (auth.json) at ${path}: invalid JSON`);
  }

  const tokens = isRecord(parsed) && isRecord(parsed.tokens) ? parsed.tokens : undefined;
  const accessToken = stringClaim(tokens, "access_token");
  const refreshToken = stringClaim(tokens, "refresh_token");
  const accountId =
    stringClaim(tokens, "account_id") ??
    codexAccountId(stringClaim(tokens, "id_token"));
  const expiresAt = numberClaim(readClaims(accessToken), "exp");

  if (accessToken === undefined || refreshToken === undefined) {
    throw new ProviderError("auth", `invalid Codex credentials (auth.json) at ${path}: missing tokens`);
  }
  if (accountId === undefined) {
    throw new ProviderError("auth", `invalid Codex credentials (auth.json) at ${path}: missing account_id`);
  }
  if (expiresAt === undefined) {
    throw new ProviderError("auth", `invalid Codex credentials (auth.json) at ${path}: access token without exp`);
  }

  return { accessToken, refreshToken, accountId, expiresAt };
}

const REVOKE_URL = "https://auth.openai.com/oauth/revoke";

/**
 * CR-5 (#963): revokes ASTRO's own refresh token. Best effort on purpose: a
 * rejected or unreachable endpoint returns `false` so the caller can still delete
 * the local entry. The token never appears in an error, only in the request body
 * (I-03). Abort propagates so a cancelled logout does not hang.
 */
export async function revokeCodexToken(
  token: string,
  fetchFn: FetchLike,
  signal?: AbortSignal,
): Promise<boolean> {
  throwIfAborted(signal);
  const body = new URLSearchParams({
    token,
    token_type_hint: "refresh_token",
    client_id: CLIENT_ID,
  }).toString();
  try {
    const response = await fetchFn(REVOKE_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
      redirect: "error", // the refresh token never follows to another host (I-03)
      signal,
    });
    // Drain the body: some runtimes keep the socket open otherwise.
    await response.text().catch(() => "");
    return response.ok;
  } catch (error) {
    if (isAbortError(error, signal)) throw error;
    return false;
  }
}

/**
 * Renova os tokens em memória via endpoint OAuth do Codex.
 * Não grava no `auth.json`; o arquivo de credenciais permanece somente leitura.
 */
export async function refreshCodexTokens(
  tokens: CodexTokens,
  fetchFn: FetchLike,
  signal?: AbortSignal,
): Promise<CodexTokens> {
  throwIfAborted(signal);
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: tokens.refreshToken,
    client_id: CLIENT_ID,
  }).toString();

  let response: Response;
  try {
    response = await fetchFn(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
      redirect: "error", // o refresh token nunca segue para outro host (I-03)
      signal,
    });
  } catch (error) {
    if (isAbortError(error, signal)) throw error;
    if (isRedirectRefusal(error)) {
      throw new ProviderError("invalid_request", "Codex credential refresh refused the redirect");
    }
    throw new ProviderError("outage", "network failure refreshing the Codex credentials");
  }

  let text: string;
  try {
    text = await response.text();
  } catch {
    throw new ProviderError(
      "outage",
      "failed to read the Codex credential refresh response",
      response.status,
    );
  }

  if (!response.ok) {
    throw refreshError(response.status, text);
  }

  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new ProviderError(
      "outage",
      "Codex credential refresh response is not valid JSON",
      response.status,
    );
  }

  const fields = isRecord(payload) ? payload : undefined;
  const accessToken = stringClaim(fields, "access_token");
  if (accessToken === undefined) {
    throw new ProviderError(
      "outage",
      'Codex credential refresh response without "access_token"',
      response.status,
    );
  }

  const refreshToken = stringClaim(fields, "refresh_token") ?? tokens.refreshToken;
  const expiresIn = numberClaim(fields, "expires_in");
  const expiresAt =
    numberClaim(readClaims(accessToken), "exp") ??
    Math.floor(Date.now() / 1000) + (expiresIn ?? DEFAULT_EXPIRES_IN_SECONDS);

  return { accessToken, refreshToken, accountId: tokens.accountId, expiresAt };
}

function refreshError(status: number, body: string): ProviderError {
  if (status === 429) {
    const errClass: ErrorClass = body.toLowerCase().includes("insufficient_quota")
      ? "hard_quota"
      : "transient_rate_limit";
    return new ProviderError(errClass, "Codex credential refresh rate limited (HTTP 429)", status);
  }
  if (status >= 500) {
    return new ProviderError("outage", `Codex credential refresh failed (HTTP ${status})`, status);
  }
  if (status >= 400) {
    return new ProviderError(
      "auth",
      `Codex credential refresh rejected (HTTP ${status}); log in to Codex again`,
      status,
    );
  }
  return new ProviderError("outage", `Codex credential refresh failed (HTTP ${status})`, status);
}
