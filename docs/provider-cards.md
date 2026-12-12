# Provider model cards (#553, #601)

Each provider folder holds the adapter (endpoint/credential) and an offer file; model facts live once in `src/models/catalog.ts` and the catalog only composes. The wire adapter stays shared by `kind`; the provider `adapter.ts` is the descriptor read by the wizard and the catalog. Retry/quota detail stays in `docs/providers.md`.

| File | Owns | Does not own |
|---|---|---|
| `src/providers/<provider>/adapter.ts` | `key`, `name`, `kind`, `baseUrl`/`credentialsPath`, `credentialRef`, `quotaDomain` | model facts, price, secret |
| `src/providers/<provider>/<provider>_models.ts` | offers: `ref`, `price`, `free`, `status`, `retiredAt`, `replacement`, `callMethod`, `overrides` | context, reasoning, efforts, tags |
| `src/models/catalog.ts` | facts: `context`, `maxOutput`, `reasoning`, `reasoningOffAllowed`, `efforts`, `tools`, modalities, `tags`; `ModelId` | price, status, endpoint |
| `src/providers/seed.ts` | `ProviderModel`/`ModelCard`/`ProviderAdapterSeed`, `effectiveCard`, `profileModelsFor` | provider-specific data |
| `src/providers/catalog.ts` | composes offers into `PROVIDER_CATALOG` | inline model data |

Precedence: provider override > catalog fact > code default. Editing a fact in `src/models/catalog.ts` changes every offer that points at that `ref`; a gateway divergence becomes an explicit `overrides` entry instead of a copy of the other facts. `effectiveCard` clamps `maxOutput` to the effective `context`. A session may add catalog cards for configured providers as transient models (#921); `config.models` still wins on the same ref.

## Offer (`ProviderModel`)

| Field | Type | Rule |
|---|---|---|
| `ref` | `ModelId` | Curated id in `src/models/catalog.ts`; unknown or misspelled ids do not compile |
| `price` | `PriceConfig \| null` | `null` = uncurated (`n/d`, D-10); `verificado: false` until checked at the source |
| `free` | boolean | Declared free; when `true`, price 0/0 or `null` |
| `status` | `active`/`deprecated`/`disabled` | State in this offer; default `active`. A non-active seed card makes a live reference fail closed even when the config entry defaults to active (#754) |
| `retiredAt` | ISO date | Retirement date named by the typed reference error for a deprecated offer |
| `replacement` | `ModelId` | Substitute named by the typed reference error for a deprecated offer |
| `callMethod` | `chat-completions`/`responses` | Adapter endpoint; default `chat-completions` |
| `overrides` | `Partial<ModelFacts>` | Only what the gateway changes; wins over the catalog |
| `call` | `CallConfig` | Wire call profile for this offer (for example `reasoning.effort`). The allowed levels come from the effective `efforts`, so a level the model does not accept is never sent; a missing mapping fails closed at composition |

## Facts (`ModelFacts`)

| Field | Type | Rule |
|---|---|---|
| `context` | number | Context window in tokens, > 0 |
| `maxOutput` | number | Output cap in tokens, > 0 and ≤ `context` |
| `reasoning` | boolean | The model reasons; it may expose no configurable levels (toggle-only or always-on) |
| `reasoningOffAllowed` | boolean | `false` = always-on reasoning; the built-in `openai-compat`/`codex-oauth` adapters reject an off request with `invalid_request` before the wire (#754, #755) |
| `efforts` | `EffortLevel[]` | Empty when the model exposes no configurable levels; otherwise the documented levels. On an off-disabled card, level 0 maps to the lowest accepted level, never an off token |
| `tools` | boolean | Tool calling support |
| `modalities` | `{ input, output }` | `text`/`image`/`audio`/`video`/`file` (input; output is `text`) |
| `tags` | `Tag[]` | Closed vocabulary from `src/tags.ts`; a typo in a fact or override does not compile (I-21) |

`profileModelsFor(cards)` projects `{id, tags, context}` — the shape `profiles.ts` and the wizard consume. `CatalogEntry.cards` keeps the effective card (facts + overrides) for the `/provider` UI (#555), and `astro models list --seeds --json` exposes it (JSON extension, #553).

## Overrides in `doctor` and `/usage` (#625)

`effectiveCard` validates the merged facts at resolution: `context` and `maxOutput` are positive integers, a declared `maxOutput` cannot exceed the context, `reasoning: false` requires an empty effort list, and `reasoning: false` requires `reasoningOffAllowed: true` (there is no reasoning to disable). A reasoning model may carry an empty `efforts` list when it exposes no configurable levels. A violation throws `ModelOverrideError` naming `ref.field` and whether the catalog fact or the provider override is at fault; `PROVIDER_CATALOG` drops that offer's card and records the error instead of crashing startup, and `astro doctor` reports one `fail` per recorded error, including an offer that is not the active model.

When an override changes a fact, `astro doctor` and `/usage` show the effective value next to the catalog value for the active model, for example `context 64000 (catalog 400000)`; `reasoningOffAllowed` appears as `reasoningOff` when it changes. Without an override both outputs are unchanged. `price`, `free` and `status` stay offer-owned, so they are not overridable facts; `price: null` on a paid offer stays `n/d`, never zero.

## Invariants

- I-03: a card never carries a credential value; only `credentialRef` (variable name) and `fonte` (public URL).
- I-21: a tag outside the vocabulary fails the catalog test; tags are curated once, not per provider.
- Parity (#553): moving a model into the new layout does not change `PROVIDER_CATALOG` output; `tests/provider-layout.test.ts` compares against the previous snapshot.
