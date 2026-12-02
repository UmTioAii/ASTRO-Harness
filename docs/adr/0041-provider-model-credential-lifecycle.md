# ADR-0041: provider, model and credential lifecycle

One-line summary: define atomic configuration and attempt boundaries together with safe reference, removal, diagnostic, reporting and credential-export policies.

- Status: accepted
- Date: 2026-11-28
- Issue: #668
- Related decisions: ADR-0019, D-18

| Covers | Does not cover |
|---|---|
| PL-1 through PL-8 and their shared architectural boundaries | Credential pools, automatic rotation or a credential-export command |

## Context

Configuration, provider selection and credentials can change while approval or streaming is suspended. Re-reading mutable session state can mix models, prices, audit destinations, endpoints and credentials in one turn. Lifecycle operations also need one fail-closed policy for stale references and credential material.

## Decision

| ID | Contract |
|---|---|
| PL-1 | One `AgentSession.send`, `astro run` or `astro resume` freezes its effective configuration. A valid reload applies at the next turn and never rewrites an active attempt. |
| PL-2 | A missing or inactive executable reference fails closed before a provider request with a typed restore/switch/migrate error; no silent substitution is allowed. |
| PL-3 | One logical call captures provider, model, endpoint and credential revision atomically. Same-provider retries reuse it; a later logical call recaptures it and rejects a credential revision change during the turn. |
| PL-4 | Only `transient_rate_limit`, `outage` and `network_timeout` retry on the same provider. D-18 fallback behavior remains unchanged. |
| PL-5 | Removal is denied for live references, identity-revealing layer changes or active executions. Permitted interactive removal requires confirmation and sanitized intent/outcome audit. |
| PL-6 | Offline doctor reports readable stale provider/model references and sources through safe or redacted descriptors. |
| PL-7 | Requested-model reporting remains unchanged; safe identities that served primary completions form an additive, ordered, duplicate-free list. |
| PL-8 | No common API or diagnostic exports credential material. ADR-0019 remains the owning export policy and no export command is added. |

## Turn runtime boundary

`AgentSession.send` synchronously loads and validates a `TurnSnapshot` before its first `await`. The snapshot owns the effective config, registry, selected model, auditor, ledger and their resolved paths. Attachment handling, guards, accounting, provider execution and `TurnResult` consume that local snapshot.

`runTask` accepts either that frozen runtime or a `configPath`, never both. The frozen branch performs no config/store load and constructs no replacement registry, auditor or ledger. The direct branch loads effective config once with the existing run/resume selection flags.

An invalid entry load aborts the attempted turn before attachment approval or provider requests and leaves the last valid session state inspectable. Detailed descriptors, acceptance scenarios and implementation sequencing remain owned by the provider-lifecycle specification.

## Consequences

- Reload during approval or streaming affects only a later turn; audit and cost stay on the originating destinations.
- Fallback remains a new logical call rather than permission to mix attempt state.
- Reference and credential failures prefer an explicit actionable stop over silent changes to destination or billed account.

## Alternatives discarded

- Reloading at each helper or model call: permits partially rewritten turns.
- Supplementing an injected runtime with disk state: reintroduces non-atomic composition.
- Automatic reference migration, credential rotation or general credential export: outside this contract.
