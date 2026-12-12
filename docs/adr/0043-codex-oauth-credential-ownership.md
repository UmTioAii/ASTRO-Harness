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

PL-3 makes `auth.json` read-only for ASTRO. Refresh can rotate the refresh token, so ASTRO discards the rotation and a restart reuses a stale token, failing with `refresh_token_reused` until manual re-login. Writing the shared file would only move the failure to the Codex CLI: the backend detects reuse per token and revokes per token (`/oauth/revoke`), so two clients on one lineage break each other.

The login flow already produces an independent grant (`codex-login.ts`); only the persistence destination is wrong (`saveCodexAuth` writes the shared file).

## Decision

| ID | Contract |
|---|---|
| CR-1 | ASTRO authorizes itself (device flow or PKCE) and owns the resulting grant. |
| CR-2 | One vault entry per account, keyed `codex-oauth:<account_id>`, carrying a random `revision`. |
| CR-3 | Refresh rotation is persisted only in the vault, atomically (tmp+rename, `0600`). |
| CR-4 | `~/.codex/auth.json` is read-only for ASTRO and used only as a fallback. |
| CR-5 | Logout revokes ASTRO's refresh token, then deletes the entry. A failed revoke still deletes the local entry and records a sanitized warning; it never blocks the user. |
| CR-6 | Cross-process locking serializes read→refresh→write; in-process single-flight prevents duplicate refreshes. |
| CR-7 | When the fallback file exists, `astro doctor` compares its account id with the vault entry and reports divergence; the call path never reads it. |

## Consequences

- No shared lineage and no shared file: either client refreshes without invalidating the other.
- PL-3 gains a real credential revision, which `auth.json` never had.
- Migration never imports tokens of ambiguous provenance. When the origin cannot be proven, ASTRO requests one new login; the read-only fallback keeps existing installations working until then.
- Windows uses DPAPI (`ProtectedData.Protect`, entropy `astro:<user>`), dir `0700`, file `0600`, atomic replace. Other platforms keep the `plain` `0600` limitation from ADR-0019 until a native backend exists.
- Tokens never reach logs, audit, ledger or errors (I-03).

## Validation before implementation

- Two-grant probe: authorize twice for the same account, keep both lineages valid, then confirm that rotating one does not invalidate the other and that `/oauth/revoke` targets only the revoked token. Per-token reuse and revoke are observed in `openai/codex` (`login/src/auth/manager.rs`, `login/src/auth/revoke.rs`), not publicly documented; the probe turns the observation into evidence before any code.
- Tests: rotation persisted, single-flight, revision change rejected, account divergence reported, revoke failure still deletes locally, and `auth.json` byte-identical after a full refresh cycle.
- Rollback: revert the change; the vault entry is ignored and the read-only fallback keeps the provider usable.

## Residual risks

| Risk | Mitigation |
|---|---|
| Backend may cap concurrent sessions per account. | Two-grant probe gates implementation. |
| Vault deleted without revoking leaves a valid orphan. | Revoke on delete; document the window. |
| Non-Windows stores the secret in clear `0600`. | ADR-0019 limitation, tracked separately. |
