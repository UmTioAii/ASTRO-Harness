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
export const CODEX_VAULT_PREFIX = "codex-oauth:";

export function codexVaultProviderId(accountId: string): string {
  return `${CODEX_VAULT_PREFIX}${accountId}`;
}

/** Account id of a Codex vault entry, or `undefined` for another provider. */
export function codexVaultAccountOf(providerId: string): string | undefined {
  return providerId.startsWith(CODEX_VAULT_PREFIX) ? providerId.slice(CODEX_VAULT_PREFIX.length) : undefined;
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

/** One resolved grant: tokens, entry id for the error/audit ref, and the revision. */
export interface CodexVaultGrant {
  tokens: CodexVaultTokens;
  id: string;
  revision: string;
}

/** Result of a lookup: absence (fallback applies) is distinct from a bad entry. */
export type CodexVaultLookup =
  | { kind: "none" }
  | { kind: "invalid" }
  | { kind: "grant"; grant: CodexVaultGrant };

export function lookupCodexVault(vault: Vault, accountId: string): CodexVaultLookup {
  const entry = vault.resolve(codexVaultProviderId(accountId));
  if (entry === undefined) return { kind: "none" };
  const tokens = parseTokens(entry.value, accountId);
  return tokens === undefined
    ? { kind: "invalid" }
    : { kind: "grant", grant: { tokens, id: entry.id, revision: entry.revision } };
}

/** Active vault entry for the account, with the revision PL-3 captures. */
export function readCodexVault(
  vault: Vault,
  accountId: string,
): { tokens: CodexVaultTokens; revision: string } | undefined {
  const lookup = lookupCodexVault(vault, accountId);
  if (lookup.kind !== "grant") return undefined;
  return { tokens: lookup.grant.tokens, revision: lookup.grant.revision };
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

/**
 * CR-3: persists a rotation only when the entry still carries the revision the
 * refresh started from. `false` means another process rotated it or removed it
 * first, and the caller must fail closed instead of overwriting a newer lineage.
 * The `id_token` from the entry is carried over: a refresh response has none.
 */
export function rotateCodexVault(
  vault: Vault,
  grant: CodexVaultGrant,
  tokens: CodexTokens,
  now: Date = new Date(),
): boolean {
  const payload: CodexVaultTokens = {
    ...tokens,
    ...(grant.tokens.idToken === undefined ? {} : { idToken: grant.tokens.idToken }),
  };
  return vault.rotateExpected(grant.id, grant.revision, JSON.stringify(payload), now);
}

/**
 * Removes the account entry only when it still carries `expectedRevision`
 * (compare-and-delete). There is deliberately no unguarded delete: a logout that
 * revokes one token must not delete an entry a concurrent refresh just rotated.
 */
export function removeCodexVault(vault: Vault, accountId: string, expectedRevision: string): boolean {
  const entry = vault.resolve(codexVaultProviderId(accountId));
  return entry === undefined ? false : vault.removeExpected(entry.id, expectedRevision);
}
