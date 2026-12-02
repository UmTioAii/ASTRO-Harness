# ADR-0025: routing — fixed rules, matrix and shadow

- Status: accepted
- Date: 2026-11-05
- Issue: #380
- Related decisions: ADR-0007, ADR-0011, ADR-0024, I-06, I-21, C5, F-07

## Context

I-06/ADR-0011 require a reproducible, recorded choice; the v3.0 plan adds task labeling, a capability matrix, shadow routing, a `vision` filter and a cost policy. An LLM classifier would break replay and I-06. `free` cannot become a tag without violating the closed vocabulary (D-17/I-21): it is price, not capability.

## Decision

**Fixed classifier.** The task label is a deterministic function of: prompt size, image presence, `@path` presence, command type and per-tag success history in the ledger. The label and the choice go to the ledger; no LLM participates in the decision. Same label + same config + same matrix reproduce the choice (I-06).

**Layers.** 1) task label (fixed rule); 2) F-07 capability matrix (strength per type, 1M in/out cost, p50/p90 latency fed by the ledger); 3) declarative policy: a cost ceiling filters, a fixed model is respected, with no constraint pick the cheapest that clears the quality bar — **only after C5**. The matrix is curated; the ledger only calibrates.

**Vision and free.** A prompt with an image restricts the pool to `vision`-tagged models before the cost policy; if none fits the ceiling, the run stops with an explicit message. `free` is a price filter (`pricing.prompt == 0 && pricing.completion == 0`) or a `:free` slug, not a tag; `:free` does not inherit the base's rate limit/context. Tags remain role/capability (I-21).

**Shadow.** Two weeks recording what would have been chosen (`routing.shadow`) without changing execution; enforcement only after C5 + calibration against the ledger. Shadow does not swap provider/credential (I-08/ADR-0009).

**Ledger.** `routing.label`, `routing.choice`, `routing.shadow`, `routing.reason` and the candidate snapshot; replay uses the label and the snapshot, never a classifier. Profile fallback stays in ADR-0009.

## Consequences

- Gain: deterministic cost/quality, safe shadow and replay without an LLM.
- Cost: keep the rules/matrix curated; run shadow before enforcement; routing fields in the ledger.
- Invariants affected: I-06 (replay), I-21 (tags), I-08 (identity/fallback).

## Rejected alternatives

- LLM classifier: not reproducible (I-06).
- Cheapest only: ignores the quality bar.
- Always a fixed model: does not adapt to the task.
- `free` as a tag: mixes price with capability (I-21).
