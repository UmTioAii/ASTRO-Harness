/**
 * ADR-0043 (#963): the vault entry that owns an ASTRO-issued Codex OAuth grant.
 *
 * One entry per account. The vault deactivates other entries of the same
 * `providerId` when one is created, so the account id is part of the provider id:
 * two accounts must not deactivate each other. The secret is the token JSON; the
 * vault supplies encryption, `0600` and the `revision` PL-3 captures.
 */
import type { Vault } from "../vault";
import type { CodexTokens } from "./codex-auth";

/** Tokens stored in the vault: the Codex set plus the OIDC id token when present. */
export interface CodexVaultTokens extends CodexTokens {
  idToken?: string;
}

/** Vault provider id for one account; the account id is part of the key. */
const CODEX_VAULT_PREFIX = "codex-oauth:";

export function codexVaultProviderId(accountId: string): string {
  return `${CODEX_VAULT_PREFIX}${accountId}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseTokens(value: string, accountId: string): CodexVaultTokens | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const { accessToken, refreshToken, expiresAt, idToken } = parsed;
  if (typeof accessToken !== "string" || accessToken.length === 0) return undefined;
  if (typeof refreshToken !== "string" || refreshToken.length === 0) return undefined;
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return undefined;
  // A payload for another account is not adopted silently (ADR-0043, PL-3).
  if (typeof parsed.accountId !== "string" || parsed.accountId !== accountId) return undefined;
  return {
    accessToken,
    refreshToken,
    accountId,
    expiresAt,
    ...(typeof idToken === "string" && idToken.length > 0 ? { idToken } : {}),
  };
}

/** Every active account id; more than one cannot be resolved without a choice. */
export function activeCodexVaultAccounts(vault: Vault): string[] {
  return vault
    .list()
    .filter((entry) => entry.active && entry.providerId.startsWith(CODEX_VAULT_PREFIX))
    .map((entry) => entry.providerId.slice(CODEX_VAULT_PREFIX.length))
    .sort();
}

/** Active vault entry for the account, with the revision PL-3 captures. */
export function readCodexVault(
  vault: Vault,
  accountId: string,
): { tokens: CodexVaultTokens; revision: string } | undefined {
  const entry = vault.resolve(codexVaultProviderId(accountId));
  if (entry === undefined) return undefined;
  const tokens = parseTokens(entry.value, accountId);
  return tokens === undefined ? undefined : { tokens, revision: entry.revision };
}

/** Creates the account entry, or rotates the existing one in place. */
export function saveCodexVault(vault: Vault, tokens: CodexVaultTokens, now: Date = new Date()): void {
  const providerId = codexVaultProviderId(tokens.accountId);
  const secret = JSON.stringify(tokens);
  const existing = vault.resolve(providerId);
  if (existing === undefined) {
    vault.create({ providerId, label: tokens.accountId, secret }, now);
    return;
  }
  vault.rotate(existing.id, secret, now);
}

/** Removes the account entry; `false` when there was nothing to remove. */
export function removeCodexVault(vault: Vault, accountId: string): boolean {
  const entry = vault.resolve(codexVaultProviderId(accountId));
  return entry === undefined ? false : vault.remove(entry.id);
}
