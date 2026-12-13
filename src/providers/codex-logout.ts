/**
 * CR-5 (#963): logout of the ASTRO-owned Codex grant. The refresh token is
 * revoked at the endpoint, then the vault entry is deleted. A failed revoke never
 * blocks the user: the local entry goes anyway and the warning is sanitized, so
 * the token itself never reaches a message, log or audit (I-03).
 */
import type { FetchLike } from "./types";
import { revokeCodexToken } from "./codex-auth";
import { activeCodexVaultAccounts, lookupCodexVault, removeCodexVault } from "./codex-vault";
import type { Vault } from "../vault";

export interface CodexLogoutInput {
  vault: Vault;
  /** Injetável em testes; default `fetch`. */
  fetchFn?: FetchLike;
  /** Conta explícita; obrigatória quando mais de um grant está ativo. */
  account?: string;
  signal?: AbortSignal;
}

export interface CodexLogoutResult {
  /** Accounts whose entry was deleted. */
  removed: string[];
  /** How many refresh tokens the endpoint accepted for revocation. */
  revoked: number;
  /** Sanitized reason when the remote revoke failed; the entry is gone anyway. */
  warning?: string;
}

const REVOKE_FAILED = "the remote revoke failed; the local grant was deleted anyway";

/**
 * Removes the Codex grant: revoke first, delete regardless. With more than one
 * active account the caller must name one; guessing would revoke the wrong
 * lineage. An entry that cannot be parsed is deleted without a revoke, because
 * there is no token to send.
 */
export async function logoutCodex(input: CodexLogoutInput): Promise<CodexLogoutResult> {
  const { vault, signal } = input;
  const fetchFn = input.fetchFn ?? fetch;
  const accounts = activeCodexVaultAccounts(vault);
  const targets = input.account === undefined ? accounts : [input.account];
  if (input.account === undefined && accounts.length > 1) {
    throw new Error(
      `more than one active Codex grant (${accounts.length}); name the account to log out`,
    );
  }
  const removed: string[] = [];
  let revoked = 0;
  let warning: string | undefined;
  for (const account of targets) {
    const lookup = lookupCodexVault(vault, account);
    if (lookup.kind === "grant") {
      if (await revokeCodexToken(lookup.grant.tokens.refreshToken, fetchFn, signal)) {
        revoked++;
      } else {
        warning = REVOKE_FAILED;
      }
    }
    if (removeCodexVault(vault, account)) removed.push(account);
  }
  return { removed, revoked, ...(warning === undefined ? {} : { warning }) };
}

/** One sanitized line for the CLI; the token and the account id never mix. */
export function formatCodexLogout(result: CodexLogoutResult): string {
  if (result.removed.length === 0) return "no Codex grant in the vault";
  const accounts = result.removed.join(", ");
  const revoke =
    result.warning !== undefined
      ? "revoke failed"
      : result.revoked === result.removed.length
        ? "token revoked"
        : result.revoked === 0
          ? "no token to revoke"
          : "partially revoked";
  return [`logged out: ${accounts} (${revoke})`, ...(result.warning === undefined ? [] : [`warning: ${result.warning}`])].join("\n");
}
