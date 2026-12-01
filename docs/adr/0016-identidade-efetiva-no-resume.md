# ADR-0016: effective agent identity on resume

- Status: accepted
- Date: 2026-10-29
- Issue: #163
- Related decisions: I-08, I-19, ADR-0002, ADR-0009

## Context

`astro resume` compared only the recorded model **id** with the current config. If the config changed the provider or the credential while keeping the id (`a/m1` → `b/m1`, `KEY_A` → `KEY_B`), the run resumed on another account/provider with no gate and no swap event — an I-08 violation. The `agent.created` event recorded `model` and `profile`, but not the effective identity.

## Decision

- `agent.created` now records `provider` and `credentialRef` (the variable name, never the value, I-03). `agent.identity` updates the identity of an already active agent.
- `resume` compares the recorded provider, model and `credentialRef` with the config. Divergence → `replay_incomplete`, before creating a provider or calling the network. There is no interactive gate in this slice: refusing is safer than asking approval for an identity the ledger does not describe.
- Old ledger (without `provider`/`credentialRef`) is accepted **once**; the resume records an `agent.identity` event with the current identity, and the next resume already compares.
- `run.started` also records `provider` and `credentialRef` for direct audit reading.

## Consequences

- Silent provider/credential swaps on a resumed run no longer exist; the error names both sides and never the key value.
- Old ledgers remain resumable, with one extra event on the first attempt; if the config is wrong and the credential is missing, the first attempt still fixes the identity (documented).
- `LEDGER_SCHEMA_VERSION` goes to 2 because old readers treat `identity` as `destroyed` (ADR-0002).
- `agentActive` considers `created` **or** `identity` as a live agent; only `destroyed` ends it.
- Ledger readers gain two optional fields; old consumers ignore them.

## Alternatives discarded

- Keeping the comparison by `id` only: keeps the silent swap.
- `approveSwap` gate on resume: would require describing the original identity to the approver and an interactive path; left for when the full identity is in `run_state` (follow-up).
