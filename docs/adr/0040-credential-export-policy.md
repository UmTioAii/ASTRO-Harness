# ADR-0040: credential export policy

Status: Proposed · Date: 2026-12-02 · Issue: #668, #777 · Related: I-03, ADR-0019 (local vault)

## Context

I-03 forbids a secret in any log, audit, ledger, error or prompt. Today nothing exports a credential: `astro doctor` redacts, a config dump shows only `credentialRef`, and `providers vault-import` imports instead of exporting. The contract holds by construction, not by statement — and a harness without a written rule eventually grows an `export --with-secrets` flag.

## Decision

Credentials are never exported through a common API, diagnostic or export command. Any future export is a separate, explicit operation with its own consent and a user-named destination path, decided on its own issue — never bundled into another feature. Such an operation never relaxes I-03: the value never enters a model context, log, audit entry, ledger row, error or prompt; its audit event carries metadata only, written through the canonical `Auditor`; and the issue that implements it amends the exception list in `docs/invariants.md` (today ADR-0026 is the only exception).

## Consequences

- One line of contract; the zero-secret sweep covers the repository state, and a future export demands its own RED test before it exists.
- A future export cannot arrive as a side effect of another flag.

## Alternatives discarded

- Export with redaction by default: invites the `--with-secrets` escape hatch.
- Export with a confirmation prompt only: no audit trail, no redaction review.