# ADR-0007: declarative model pool (profile → model)

- Status: accepted
- Date: 2026-10-24
- Issues: #82, #83, #84, #85, #86
- Related decisions: D-05, D-10, D-15, D-17, D-20

## Context

Agents reference models by raw `<provider>/<id>`. A named-profile layer (e.g. `coding-premium`, `cheap-explorer`) lets you swap the model for every agent that uses it in one place, without editing each agent; without it, C4 (#58) and C6 (#60) stay coupled to raw model names. Price and tags already live in `models[]` (D-05, D-10); duplicating them per profile would create three sources of truth (`models[]`, the C6 global override, the profile).

## Decision

A profile is a declarative alias: `modelPool[name] = { model: "<provider>/<id>", capabilities? (F-07, #81), fallback? (F-31, #86) }`. The `model` field must exist in `models[]` and be `active`. **Pricing in the profile is forbidden**: price and tags are inherited from `models[]`; the only override remains the global `pricing` of C6 (#60). `agents[*].profile?` and `agent.profile?` are optional and resolve through the Registry; without a profile, direct `agents[*].model` remains valid (smooth migration; deprecating direct `model` only in a documented future version). The LLM never picks a model at runtime (I-06): the config picks the profile; the pool resolves it. The `modelPool` section is additive in the config under the global semver (no nested version). The ledger records `profile` additively (`schemaVersion` stays 1, ADR-0002) and the handoff artifact carries optional `from_profile?`/`to_profile?` (ADR-0006).

## Consequences

- Gain: model swap centralized per profile; determinism preserved; a single source of price.
- Cost: `validateConfig` gains the `modelPool` section (a section without a validator is dropped by the whitelist); the CLI gains `pool list`, `agents list`, `cost --by-agent` and `pool health`.
- Invariants affected: I-01 (agent declares a model pool), I-06 (reproducible placement), I-21 (closed-vocabulary capabilities).

## Rejected alternatives

- Pricing per profile: a third source of price; violates D-10 and the no-duplication principle for `models[]`.
- LLM picks the model at runtime: breaks I-06 and the auditability of the choice.
- Replacing `agents[]`/`models[]`: `modelPool` extends the existing config, it does not replace it.
- Self-adjusting dynamic pool: YAGNI until C5 (#59) provides a baseline.
