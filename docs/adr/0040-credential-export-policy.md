# ADR-0040: credential export policy

Status: Proposed · Issue: #668 · Related: I-03, ADR-0019 (local vault)

## Context

I-03 forbids a secret in any log, audit, ledger, error or prompt. Today nothing exports a credential: `astro doctor` redacts, a config dump shows only `credentialRef`, and `providers vault-import` imports instead of exporting. The contract holds by construction, not by statement — and a harness without a written rule eventually grows an `export --with-secrets` flag.

## Decision

Credentials are never exported through a common API, diagnostic or export command. Any future export is a separate, explicit operation with its own consent, its own audit event and its own redaction rules, decided on its own issue — never bundled into another feature.

## Consequences

- One line of contract; the zero-secret sweep (`tests/security-zero-secret.test.ts`) already covers it.
- A future export cannot arrive as a side effect of another flag.

## Alternatives discarded

- Export with redaction by default: invites the `--with-secrets` escape hatch.
- Export with a confirmation prompt only: no audit trail, no redaction review.