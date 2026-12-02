# ADR-0012: call profile with effort scale, thinking and forbidden parameters

- Status: accepted
- Date: 2026-10-28
- Issue: #120
- Related decisions: D-15, ADR-0007, ADR-0011

## Context

Providers diverge on effort and reasoning parameters (Anthropic `thinking`, OpenAI `reasoning.effort`, DeepSeek, Kimi — E6 requires re-verification per provider before coding). The harness needs a uniform layer (`lvl` 0–4) on top of the pool (ADR-0007) without persisting reasoning text (I-03) and without letting the model inject parameters (I-01).

## Decision

**Per-model schema (D-CFG1).** `call.thinking {mode: toggle|always|adaptive|none, param, on, off}`, `call.effort {param, map {"0".."4"}}`, `call.forbidden: string[]` — each field with non-discard validation in the `validateNamedAgent` pattern.

**Scale and automation (E1–E5).** `lvl` 0 `low` … 4 `ultra` resolves through the effort map (E1); thinking is separate from effort (E2); a user-fixed value is never overwritten by the automatic path (E3); going up 1–2 levels is automatic, 3+ asks for approval (E4); going down is always automatic (E5). E4 approval is about the parameter, not an identity swap (I-08 untouched).

**Forbidden and reasoning (E7, E8, Q-08).** A parameter in `forbidden` is removed before sending and recorded as `param.stripped`; the ledger `usage` gains `lvl`, `effort`, `thinking` validated on write. Reasoning text returned by the provider is NOT persisted (Q-08 default: only the token count goes into usage).

**Unverified parameter (E9).** A provider without a verified parameter (e.g. GLM via NIM) is not hardcoded: it requires explicit config and a documented limitation.

**E6 in implementation.** Re-verification of the official values per provider (Anthropic/OpenAI/DeepSeek/Kimi) happens before coding, in S-08 (#125); divergence is recorded, the official value wins.

**Implementation (S-08, #125).** `src/call-profile.ts` resolves `lvl`/effort/thinking and removes `forbidden` before sending; `models[].call` is validated at startup and applied by the builtin providers. The `usage` records `lvl`, `effort`, `thinking` and `param.stripped` as `[{name, reason}]` (ledger schema v3). The verified E6 table lives in `docs/providers.md`; an unverified provider (GLM via NIM) requires explicit config.

## Consequences

- Gain: uniform surface across providers; audit of what was sent and what was forbidden.
- Cost: S-08 (#125) implements; config gains the `call` section per model.
- Invariants affected: I-03 (reasoning not persisted), I-01 (nothing outside the schema is sent); `param.stripped` and `lvl`/`effort`/`thinking` live in the ledger `usage` (#122, E7), not in an audit event.

## Alternatives discarded

- Persisting reasoning text: violates I-03 (Q-08 records the opposite default).
- Single global effort: ignores the provider divergence that E6 measures.
- Thinking coupled to effort: E2 requires independent control.
