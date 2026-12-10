# ADR-0019: local credential vault with DPAPI and 0600 fallback

- Status: accepted
- Date: 2026-11-01
- Issue: #311 (slice B.1 implemented: module + storage + plain warning in health/TUI)
- Related decisions: D-03, D-21, I-03, I-07, ADR-0009, ADR-0017, ADR-0018

## Context

The TUI only accepts `credentialRef` (environment variable name) and has nowhere to store a typed key (`src/chat/provider-wizard.ts:100-113`, `src/provider/profiles.ts:117-122`). `providerAccountRefFor` already uses the `credentialRef` as the account for `openai-compat` (`src/config.ts:319-333`), so distinct variable names are already distinct accounts; two credentials of the same provider only become distinct accounts when the account becomes the credential. The local precedent is `saveCodexAuth` (`src/provider/codex-login.ts:263-282`): atomic write, 0600, `flag: "wx"`.

An external reference stores credentials in 0600 SQLite without encryption; another encrypts at OS level (DPAPI on Windows, Keychain on macOS, libsecret on Linux) and falls back to 0600 plaintext with a warning. ASTRO runs on cross-platform Bun (ADR-0017/0018), but the beta is validated on Windows first.

## Decision

**File and protection.** `~/.astro/vault.json` (`ASTRO_HOME` overrides), directory 0700, file 0600, atomic tmp+rename write. Plaintext metadata per credential: `id`, `providerId`, `label`, `scheme`, `createdAt`, `lastUsedAt`, `active`, plus the opaque `revision` added by PL-3 (#668): a random `randomUUID` set on create/rotate (never a hash of the secret), absent on legacy entries until their first rotation (`"legacy"` marker in memory). The public DTO (`VaultPublic`) omits both `secret` and `revision`. The secret stays opaque: `scheme: "dpapi"` stores the base64 blob of `ProtectedData.Protect(bytes, entropy, CurrentUser)` with entropy `astro:<user>`; `scheme: "plain"` stores the value in clear. The backend is chosen by platform: DPAPI on Windows via PowerShell (no runtime dependency); off Windows, `plain` 0600 until a native backend exists.

**Threat model.** In scope: theft of the file, backups, copies to another machine or another Windows user. Out of scope: a process running as the same user (can call `Unprotect`), memory dumps, malware and administrator. `plain` 0600 has the same exposure as the current `~/.codex/auth.json`; it is explicitly accepted so as not to block the beta, with a visible warning in the TUI and in `astro providers health`, never silent.

**Multiple credentials.** Several per provider, one `active`. `resolve(providerId)` returns the active one; `create`, `rotate`, `activate` and `remove` operate per `credentialId` without rewriting the profile. Precedence: active vault > environment variable named by `credentialRef`. The origin (`vault`, `env`, `missing`) shows in the TUI and audit; the value never.

**Accounts.** `providerAccountRefFor` returns `vault:<credentialId>` when the provider has an active vault credential; otherwise it keeps the current behavior (`credentialRef`, OAuth path or `provider:<name>`). Account resolution receives the vault; without a vault, nothing changes. `src/model-choice.ts:154` and `src/config.ts:1199-1207` now see the vault accounts. Static account validation no longer uses `max_active_exceeds_accounts`: capacity is decided at spawn and at the lock by ADR-0037 (one account shares up to the limit, default 2).

**I-03 (new text).** A secret may rest only in the local vault, DPAPI-encrypted or in a 0600 file; never in config, log, audit, ledger, cache, error, prompt or model context. In memory, only during the request that uses it. `credentialRef` and `credentialId` are the only ways to cite a credential. `src/sanitize-external.ts`, `src/secrets.ts` and the audit tests (`tests/audit.test.ts`) know the vault: they redact the `dpapi` blob and the `plain` value before log, audit or context, and the `vault.json` path joins `CRITICAL_PATHS`.

**D-03 (new text).** A credential comes from the local vault when one is active; otherwise from the named environment variable. Codex OAuth stays in `~/.codex/auth.json`. Config never stores a secret value.

**Export (#668, PL-8).** Credentials are never exported through a common API, diagnostics or `config push`: only the `credentialRef` / `credentialId` may leave the vault. Any export of a value is an explicit, separate, consented and audited operation; without one, the value stays in the vault.

**Rollback (#668, PL-5).** Add/import rollback is compare-and-delete under the vault lock (`<vault.json>.lock`), in one atomic mutation: the transaction-created credential is removed only if its ID, opaque `revision` and active state are unchanged, and the previous active credential is restored only if its ID/`revision` match and it is still inactive. Any mismatch throws a typed `vault_rollback_conflict` and mutates nothing; unknown, foreign or pre-existing refs passed to `discardSecret` are ignored, and the transaction is forgotten after its first completed discard, so a repeated discard is a no-op. Vault I/O or lock failures during rollback stay non-throwing at the handler boundary (pinned #352 behavior). No backup, hash or secret persistence is created; errors, logs and public DTOs never carry the secret or the revision (the vault file itself keeps `revision` by design).

## Consequences

- Gain: the TUI accepts a typed key; N accounts of the same provider unlock `maxActive`; rotation without editing config.
- Cost: DPAPI requires spawning PowerShell (~200–400 ms per operation) and an in-memory cache; per-platform tests; `plain` is an accepted fallback.
- Invariants affected: I-03 (text above), I-07 (account becomes `vault:<id>`), I-08 (credential swap still requires approval).
- Out of scope: Keychain/libsecret, passphrase encryption, vault for Codex OAuth.

## Rejected alternatives

- Environment variable only: does not cover model creation from the TUI.
- 0600 SQLite without encryption (an external reference's model): simpler, but does not qualify as "secure at rest".
- Native Keychain as the only backend: more code per platform and the same user can still read it; kept as an evolution.
- Passphrase encryption: adds a dependency and a per-session prompt.
