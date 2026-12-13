# ADR-0043: Codex OAuth credential ownership and vault lifecycle

One-line summary: ASTRO owns an independent Codex OAuth grant per ChatGPT account and keeps it in the ASTRO vault, leaving `~/.codex/auth.json` read-only.

- Status: proposed
- Date: 2026-12-11
- Issue: #963
- Supersedes: D-03 (Codex credentials stay in `~/.codex/auth.json`) and the ADR-0019 clause that puts a Codex vault out of scope
- Related decisions: ADR-0019, ADR-0041 (PL-3), D-18

| Covers | Does not cover |
|---|---|
| Credential ownership, storage, refresh lifecycle, migration and revocation for Codex OAuth | Model discovery, usage discovery, request payload compatibility |

## Context

PL-3 makes `auth.json` read-only for ASTRO. Refresh can rotate the refresh token, so ASTRO discards the rotation and a restart may present a token the server has already replaced. The probe tolerated that reuse, but tolerance is not a guarantee, so CR-3 is a reliability measure rather than a hard failure. Writing the shared file instead would hand ASTRO the CLI's credential, which the CLI may rotate or overwrite at any time.

The login flow already produces an independent grant (`codex-login.ts`); only the persistence destination is wrong (`saveCodexAuth` writes the shared file).

**Measured (2026-12-12).** A two-grant probe on one account showed independent lineages: rotating one grant did not invalidate the other, revoking one left the other working and killed only the revoked one, and reuse of an old token was tolerated instead of being rejected with `refresh_token_reused`. The decision therefore rests on ownership and on not clobbering the CLI file, not on mutual invalidation. Evidence: #963.

## Decision

| ID | Contract |
|---|---|
| CR-1 | ASTRO authorizes itself (device flow or PKCE) and owns the resulting grant. |
| CR-2 | One vault entry per account, keyed `codex-oauth:<account_id>`, carrying a random `revision`. |
| CR-3 | Refresh rotation is persisted only in the vault, atomically (tmp+rename, `0600`). |
| CR-4 | `~/.codex/auth.json` is read-only for ASTRO and used only as a fallback. |
| CR-5 | Logout revokes ASTRO's refresh token, then deletes the entry. A failed revoke still deletes the local entry and records a sanitized warning; it never blocks the user. |
| CR-6 | Cross-process locking serializes read→refresh→write; in-process single-flight prevents duplicate refreshes. The shared refresh is not tied to one caller's cancellation: a cancelled turn stops waiting, the refresh and its persisted rotation continue for the others, and an abandoned refresh ends at the provider timeout instead of being aborted mid-rotation. |
| CR-7 | When the fallback file exists, `astro doctor` compares its account id with the vault entry and reports divergence; the call path never reads it. |

## Consequences

- No shared lineage and no shared file: either client refreshes without invalidating the other.
- PL-3 gains a real credential revision, which `auth.json` never had.
- Migration never imports tokens of ambiguous provenance. When the origin cannot be proven, ASTRO requests one new login; the read-only fallback keeps existing installations working until then.
- Windows uses DPAPI (`ProtectedData.Protect`, entropy `astro:<user>`), dir `0700`, file `0600`, atomic replace. Other platforms keep the `plain` `0600` limitation from ADR-0019 until a native backend exists.
- Tokens never reach logs, audit, ledger or errors (I-03).

## Validation before implementation

- Two-grant probe — **done on 2026-12-12**: both lineages stayed valid across rotation, `/oauth/revoke` killed only the revoked grant, and old-token reuse was tolerated. Evidence recorded on #963.
- Tests: rotation persisted, single-flight, revision change rejected, account divergence reported, revoke failure still deletes locally, and `auth.json` byte-identical after a full refresh cycle.
- Rollback: revert the change; the vault entry is ignored and the read-only fallback keeps the provider usable.

## Residual risks

| Risk | Mitigation |
|---|---|
| Backend may change reuse or revocation semantics. | Re-run the two-grant probe when the client contract changes. |
| Vault deleted without revoking leaves a valid orphan. | Revoke on delete; document the window. |
| Non-Windows stores the secret in clear `0600`. | ADR-0019 limitation, tracked separately. |
