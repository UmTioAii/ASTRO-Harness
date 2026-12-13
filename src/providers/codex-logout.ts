/**
 * CR-5 (#963): logout of the ASTRO-owned Codex grant. The refresh token is
 * revoked at the endpoint, then the vault entry is deleted with a
 * compare-and-delete against the revision that was revoked. A failed revoke never
 * blocks the user: the local entry goes anyway and the warning is sanitized, so
 * the token itself never reaches a message, log or audit (I-03).
 *
 * Two failures are kept apart: an internal deadline is just a failed revoke (the
 * entry is still deleted), while a caller cancellation rethrows and keeps the
 * entry, because deleting it after a cancelled request would leave a grant that
 * may still be valid with no local copy. Callers retry.
 */
import type { FetchLike } from "./types";
import { revokeCodexToken } from "./codex-auth";
import { codexVaultAccountOf, codexVaultProviderId } from "./codex-vault";
import type { Vault } from "../vault";

export interface CodexLogoutInput {
  vault: Vault;
  /** Injectable in tests; defaults to `fetch`. */
  fetchFn?: FetchLike;
  /** Explicit account; required when more than one account has an entry. */
  account?: string;
  signal?: AbortSignal;
  /** Deadline for one revoke request; defaults to `REVOKE_TIMEOUT_MS`. */
  timeoutMs?: number;
  /** Safety bound on delete passes; defaults to `CODEX_LOGOUT_MAX_PASSES`. */
  maxPasses?: number;
}

export interface CodexLogoutResult {
  /** Accounts whose entry was deleted. */
  removed: string[];
  /** How many refresh tokens the endpoint accepted for revocation. */
  revoked: number;
  /** Revoke requests the endpoint rejected (one per attempt, like `attempted`). */
  failed?: number;
  /** Revoke requests sent; a token repeated across entries is sent again. */
  attempted: number;
  /** Sanitized reason when a revoke failed; the entry is gone either way. */
  warning?: string;
}

const REVOKE_FAILED = "the remote revoke failed; the local grant was deleted anyway";
const CHANGED = "the Codex grant kept changing during logout; run it again";
/** One POST cannot hold the vault hostage: a hung endpoint is a failed revoke. */
export const REVOKE_TIMEOUT_MS = 10_000;
/** Safety bound on delete passes: a churning entry must fail, never loop forever. */
export const CODEX_LOGOUT_MAX_PASSES = 64;

/**
 * A revoked token needs the JSON to parse only far enough to find `refreshToken`:
 * an entry whose payload is otherwise unusable still holds a real token, and
 * deleting it without revoking would leave a valid grant with no local copy.
 */
function refreshTokenOf(secret: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(secret);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const token = (parsed as { refreshToken?: unknown }).refreshToken;
  return typeof token === "string" && token !== "" ? token : undefined;
}

/** Accounts that still hold any entry: an inactive duplicate is a live grant too. */
function accountsWithEntries(vault: Vault): Map<string, { active: number; total: number }> {
  const byAccount = new Map<string, { active: number; total: number }>();
  for (const entry of vault.list()) {
    const account = codexVaultAccountOf(entry.providerId);
    if (account === undefined) continue;
    const current = byAccount.get(account) ?? { active: 0, total: 0 };
    current.total += 1;
    if (entry.active) current.active += 1;
    byAccount.set(account, current);
  }
  return byAccount;
}

/**
 * Removes every entry of the account, active or not: a second login in another
 * window can leave an inactive duplicate behind, and its token would otherwise
 * stay valid forever. Revoke first, delete with compare-and-delete, retry once
 * when the entry rotated while the revoke was in flight.
 */
export async function logoutCodex(input: CodexLogoutInput): Promise<CodexLogoutResult> {
  const { vault, signal } = input;
  const timeoutMs = input.timeoutMs ?? REVOKE_TIMEOUT_MS;
  const maxPasses = input.maxPasses ?? CODEX_LOGOUT_MAX_PASSES;
  const fetchFn = input.fetchFn ?? fetch;
  const accounts = accountsWithEntries(vault);
  const active = [...accounts.entries()].filter(([, info]) => info.active > 0).map(([account]) => account);
  if (input.account === undefined) {
    // No guess: only one active grant may be logged out implicitly. An account
    // kept by a leftover inactive entry has to be named, so a cleanup never
    // revokes a lineage the user did not ask for.
    if (active.length === 0 && accounts.size > 0) {
      // The candidates are printed so the message is actionable: nothing else in
      // the CLI lists vault entries by account.
      const found = [...accounts.entries()]
        .map(([account, info]) => `${account} (${info.total} entries)`)
        .join(", ");
      throw new Error(`no active Codex grant; name the account to clean up (found: ${found})`);
    }
    if (active.length > 1) {
      throw new Error(`more than one active Codex grant (${active.length}); name the account`);
    }
  }
  const targets = input.account === undefined ? active : [input.account];
  const removed: string[] = [];
  let revoked = 0;
  let failed = 0;
  let attempted = 0;
  for (const account of targets) {
    const providerId = codexVaultProviderId(account);
    let previousToken: string | undefined;
    let stalls = 0;
    let finished = false;
    // Bounded: each pass either deletes one entry or records a failed compare-and-set.
    for (let guard = 0; guard < maxPasses; guard++) {
      // Re-list every pass: a concurrent login can remove and re-create the entry
      // with a different id, and a captured id would then look gone.
      const listed = vault.list().find((candidate) => candidate.providerId === providerId);
      if (listed === undefined) {
        finished = true;
        break; // nothing left for this account
      }
      const entry = vault.read(listed.id);
      if (entry === undefined) {
        // No progress: the entry keeps disappearing between list and read.
        if (++stalls > 3) throw new Error(CHANGED);
        continue;
      }
      const token = refreshTokenOf(entry.value);
      // A rotation that kept the same refresh token only changed the revision:
      // revoking it again would report a failure for a token already revoked.
      if (token !== undefined && token !== previousToken) {
        attempted++;
        const outcome = await revokeWithDeadline(token, fetchFn, signal, timeoutMs);
        if (outcome === "aborted") throw new Error("logout cancelled; the grant was kept");
        // Counted per attempt, not per entry: a failed token whose only local copy
        // this delete destroys must stay visible even if a later token succeeds.
        if (outcome === "revoked") revoked++;
        else failed++;
        previousToken = token;
      }
      if (vault.removeExpected(entry.id, entry.revision)) {
        if (!removed.includes(account)) removed.push(account);
        previousToken = undefined; // the next duplicate may hold another token
        stalls = 0;
        continue;
      }
      if (++stalls > 3) throw new Error(CHANGED);
    }
    // Leaving through the ceiling with entries still there is a failure, not success.
    if (!finished && vault.list().some((entry) => entry.providerId === providerId)) {
      throw new Error(CHANGED);
    }
  }
  return {
    removed,
    revoked,
    attempted,
    ...(failed === 0 ? {} : { failed, warning: REVOKE_FAILED }),
  };
}

/**
 * One revoke attempt. A caller cancellation wins over the internal deadline and is
 * reported as `aborted`; a timeout is just a failed revoke, so the entry is still
 * deleted (CR-5) instead of staying behind with a possibly valid token.
 */
async function revokeWithDeadline(
  token: string,
  fetchFn: FetchLike,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<"revoked" | "failed" | "aborted"> {
  const deadline = AbortSignal.timeout(timeoutMs);
  const combined = signal === undefined ? deadline : AbortSignal.any([signal, deadline]);
  try {
    return (await revokeCodexToken(token, fetchFn, combined)) ? "revoked" : "failed";
  } catch (error) {
    if (signal?.aborted === true) return "aborted";
    // A deadline or a wrapper's own timeout is a failed revoke, not a cancellation:
    // CR-5 still deletes the entry and warns.
    void error;
    return "failed";
  }
}

/** One sanitized line for the CLI; the token and the account id never mix. */
export function formatCodexLogout(result: CodexLogoutResult): string {
  if (result.removed.length === 0) {
    const head =
      result.revoked > 0
        ? "token revoked; the vault entry was already gone"
        : "no Codex grant in the vault";
    // A failure without a deletion still has to be reported (CR-5).
    return result.warning === undefined ? head : [head, `warning: ${result.warning}`].join("\n");
  }
  const accounts = result.removed.join(", ");
  const revoke =
    result.failed !== undefined
      ? `revoke failed for ${result.failed} of ${result.attempted} tokens`
      : result.revoked > 0
        ? "token revoked"
        : "no token to revoke";
  return [`logged out: ${accounts} (${revoke})`, ...(result.warning === undefined ? [] : [`warning: ${result.warning}`])].join("\n");
}
