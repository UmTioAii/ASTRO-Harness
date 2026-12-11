# Model cards as the runtime source — design

One-line summary: the model card becomes the single source the runtime consults, and the eleven broken or missing edges of the provider/model/credential graph close in one ordered set of slices (#766).

- Status: implemented (#766, closed)

| Covers | Does not cover |
|---|---|
| Fact provenance, one resolver, capability ownership, effort validation, price origin, provider snapshot, retry knobs, served-model surface, destructive-operation audit | Credential pools/rotation, model discovery, the config-application boundary ADR (PL-1, decided separately) |

## 1. Problem, from the module map

Eleven edges are broken (duplicated, unvalidated, or never reaching the runtime) or missing (no node at all): `model_config.context` duplicates `model_facts.context`; card `tools`/`modalities` have no runtime consumer; `call.effort.map` is never checked against the card; three owners set price; the seed catalog and `buildModelCatalog` never join; `maxRetries`/`retryBackoffMs` stop at the C6 chain; the vault has no credential version; removals write no audit event; the served model never reaches the report; a card fact carries no source; the ledger has no route.

Evidence: `src/models/catalog.ts` (3 facts), `src/models/overrides.ts` (`cardFor` splits at the first slash only), `src/core/config.ts:85-98` (`ModelConfig`), `src/core/registry.ts:44-65` (`require` reads config capabilities), `src/model-catalog.ts:23-45` (config-only listing), `src/capabilities.ts:14` (`CAPABILITY_KEYS`), `src/providers/openai-compat.ts:48-50` (adapter defaults), `src/vault.ts` (`rotate` in place), `src/core/app.ts:1706` (`RunReport.model` is the base model).

## 2. Decisions (local IDs of this spec — not the `D-xx` decisions of `docs/decisions.md`)

| # | Decision | Why |
|---|---|---|
| D1 | A card fact without a source is incomplete: `ModelFacts` gains `source: { url, verifiedAt, conflicts? }` | The number a user is billed by must name where it came from; the NVIDIA pages contradict themselves (1M vs 262,144) and the conflict stays visible |
| D2 | `cardFor(ref, entries)` is the one door for `provider/model`: card → config → declared fallback, and every consumer records the origin | Two catalogs and one hardcoded 128000 exist because there was no single door |
| D3 | Capability default comes from the card; `models[].capabilities` narrows or re-opens explicitly, never silently | A card that says `tools: false` must not serve a tool turn; config stays the escape hatch for a gateway that supports more than the card |
| D4 | `call.effort.map` must cover exactly the levels the card declares; a card exposes at most 5 levels; `minimal` is legacy and not exposed; `none` stays the thinking toggle | The ASTRO scale stays 0–4 (ADR-0024 escalation depends on it); 6-label providers collapse by policy, not by accident |
| D5 | Price has one flow: offer fills `models[].price` at load, `pricing` overrides (D-10 unchanged), and `priceSource` (`offer|config|pricing|none`) is recorded | Three owners meant the origin of a billed number was unknowable |
| D6 | One attempt = one snapshot: `ProviderSnapshot { provider, model, endpoint, credentialRef, credentialVersion }`, captured before the first byte, reused by every retry | Closures did this implicitly; an object makes it testable and ledger-visible; `VaultCredential.version` increments on `rotate()` |
| D7 | Retry knobs reach the adapter: `maxRetries` → `maxAttempts` (clamped to the adapter limit, documented), `retryBackoffMs` → backoff base; C6 semantics unchanged | A validated knob that changes nothing is a lie in the schema |
| D8 | The served model is a first-class output: `RunReport.servedModel`, REPL/TUI display, `LedgerEntry.route` and `fallbacks[].to_model` | The ledger already stores the served provider/model; the report showed the base model and the interactive surfaces showed the selection |

## 3. Contracts (types)

| Type | Shape | Owner |
|---|---|---|
| `ModelFacts.source` | `{ url: string; verifiedAt: string; conflicts?: Record<string, string> }` — optional in code, required for curated facts by policy | `src/models/catalog.ts` |
| `ModelFacts.modalities` | adds `video` and `file` to `ModelModality` | `src/models/catalog.ts` |
| `ProviderSnapshot` | `{ provider: string; model: string; endpoint: string; credentialRef?: string; credentialVersion?: number }` | `src/providers/snapshot.ts` (new) |
| `ResolvedFacts` | card facts + `origin: "card" \| "config" \| "fallback"` + optional notes | `src/models/overrides.ts` |
| `LedgerEntry` additions | `route?: string`; `priceSource?: PriceSource`; `snapshot?: { endpoint, credentialRef, credentialVersion }`; `fallbacks[].to_model?`; `schemaVersion` bump | `src/ledger.ts` |
| `VaultCredential` addition | `version: number` (additive; existing entries load as 1) | `src/vault.ts` |
| audit events | `provider.removed`, `credential.removed` — payload names the reference, never the secret (I-03) | `src/audit.ts` consumers |

## 4. Slices (order, RED before GREEN)

| Slice | Change | Fails first because |
|---|---|---|
| 1 | `ModelFacts.source` + card carry + doctor/`/usage` show origin and conflicts | doctor asserts the source string today |
| 2 | `cardFor` becomes the door: wizard, env profile, `buildModelCatalog`, Registry resolve through it | a consumer still returns a hardcoded window |
| 3 | Capability merge: card default, config override, `Registry.require` on the merged view; `video`/`file` modalities | a `tools: false` card is selectable today |
| 4 | Effort-map validation in `validateModel` (both lists in the error) | config with a map missing a card level loads today |
| 5 | Offer price → `models[].price` at load; `priceSource` in ledger + doctor | ledger has no origin today |
| 6 | `ProviderSnapshot` + vault `version`; snapshot travels request→response→ledger; no re-resolve inside an attempt | ledger has no snapshot version today |
| 7 | `maxRetries`/`retryBackoffMs` → adapter; C6 unchanged | adapter ignores the knobs today |
| 8 | `RunReport.servedModel` + REPL/TUI + `route`/`fallbacks.to_model` | report shows the base model today |
| 9 | `provider.removed`/`credential.removed` audit + REPL confirmation + typed broken-reference error naming a substitute | removal writes nothing today |
| 10 | Docs: `docs/providers.md`, `docs/provider-cards.md`, `docs/doctor.md`, `docs/config-parity.md` updated in the same PRs | — |

## 5. Compatibility and risk

| Risk | Mitigation |
|---|---|
| Tightening capability or effort validation rejects live configs | Validation names both values; migration note in the error; `astro doctor` reports the mismatch before the run fails |
| Ledger `schemaVersion` bump breaks readers | Additive fields only; readers ignore unknown keys; bump documented in `docs/providers.md` |
| `maxAttempts` clamp makes `maxRetries > 2` a no-op | Error at validation names the adapter limit; raising the limit is a separate decision |
| Card becomes mandatory for tools | `models[].capabilities` remains the explicit override; declared fallback facts cover unknown models |

## 6. Testing

RED before GREEN per slice, unit tests mirror `src/`; the capability merge, the effort validation, the snapshot immutability across retries and the audit payloads (no secret, ever) each get a dedicated test; `bun test` + `bun run typecheck` green before any PR is marked ready.

## 7. Out of scope

Credential pools and rotation (needs cooldown, ordering, attempt limits, non-secret key id in audit and per-account quota first), model discovery, and the config-application boundary ADR (PL-1).