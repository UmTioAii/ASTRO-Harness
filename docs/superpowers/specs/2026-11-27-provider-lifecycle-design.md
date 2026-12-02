# Provider, model and credential lifecycle — #668

One-line summary: define one governed lifecycle contract for configuration, references, attempts, removal, diagnosis and served-model reporting across an interactive turn.

- Status: approved 2026-11-28; implementation pending plan approval and explicit Git approval
- Date: 2026-11-27; updated 2026-11-28
- Issue: #668
- Input: `docs/alpha.6-provider-lifecycle.md`
- Delivery: one branch and one PR, with independent RED/GREEN commits per behaviour

| Covers | Does not cover |
|---|---|
| PL-1 through PL-8 and their acceptance tests | Credential pools or automatic rotation |
| Interactive chat, TUI/REPL, `run`, `resume` and offline doctor | Automatic reference or rename migration |
| Existing provider kinds and persisted config | Live timeline events or a credential-export command |
| Runtime credential revisions and guarded removal | A new filesystem/path policy or OAuth auth-file writes |

## 1. Contract decisions

| ID | Decision |
|---|---|
| PL-1 | A valid config change applies at the next user turn. One `AgentSession.send`, `astro run` or `astro resume` execution freezes its configuration; an in-flight attempt is never rewritten. |
| PL-2 | Every explicit executable reference fails closed before a provider request when missing or inactive. The error is typed and offers restore, explicit switch or explicit migration. |
| PL-3 | One logical provider call captures provider, model, endpoint and credential revision atomically. Every same-provider retry, including an outer C6 retry, reuses it. A later logical call recaptures it but fails before the request if the credential changed during the turn. |
| PL-4 | Only `transient_rate_limit`, `outage` and `network_timeout` retry on the same provider. Abort, `auth`, `invalid_request`, `hard_quota` and permission failures never do. D-18 fallback policy remains unchanged. |
| PL-5 | Removal is blocked by known live references, an identity-revealing layer change or an active execution. Otherwise the interactive caller confirms first. Denials, intent and outcomes are audited without secrets. |
| PL-6 | Offline doctor names readable stale provider/model references and their config sources when those values are safe to display, redacted, alongside existing checks. |
| PL-7 | The requested model remains unchanged in reports. An additive, ordered, duplicate-free list exposes every safe provider/model identity that served a primary completion in the session loop. |
| PL-8 | No common API or diagnostic exports credential material. No export command is added; ADR-0019 remains the owning policy. |

A configured availability fallback is a new logical call, not a same-provider retry. C6 may advance after `auth` or `invalid_request`; profile fallback aborts those classes as specified by D-18. Renaming an ID is remove plus add: references to the old ID fail closed until explicitly migrated.

## 2. Atomic turn snapshot and reload

`TurnSnapshot` contains the effective config, registry, selected model reference and resolved audit/ledger paths. `AgentSession.send` captures it synchronously before its first `await`, including attachment approval. Every derived value and helper in that turn consumes local snapshot state. The loaded `EffectiveConfig`, not only `AstroConfig`, is passed to `runTask`, which does not reload config, profile store or stored selection. Direct `run` and `resume` load once at their existing boundary.

The same snapshot governs preflight, attachment audit, context limits, quota/ledger accounting, model selection and the run. The session's audit path and ledger refresh at this boundary rather than remaining constructor-only exceptions. A reload or model selection during `#busy` affects only a later turn.

Loading has three separate phases:

1. **Structural validation:** unreadable files, invalid JSON/schema or invalid store preserve the last valid session state, surface the error and abort the attempted turn; the old config is not used for that turn.
2. **Readable composition:** compose layers and inventory stale references without substituting defaults for an explicit selection.
3. **Executable preflight:** resolve references required by the selected path and throw `BrokenReferenceError` before any provider request.

Raw stored selection is inspected before defaults, but only a selection actually reached after flag/env/project precedence and `ignoreStoredSelection` is executable. An orphan selection hidden by a higher-precedence choice is inert. `resume` intentionally ignores stored selection and resolves the ledger identity instead; missing/inactive resume identity fails with the same typed error and zero requests.

## 3. Safe reference inventory and typed error

A pure reference inventory is shared by preflight, removal and doctor. It covers global and current-project layers and the stored selection consumed by the loader: `agent.model`, `agents.*.model`, `agents.*.modelRouting`, model pools, `models[].provider`, provider fallbacks, `providers.*.credentialRef`, `providers.*.credentialsPath` and active profile/provider selection. Credential references in global stored profiles and the project are distinct descriptors.

Descriptors use safe-by-construction fields: layer, known config source/JSON Pointer, reference kind and failure reason. A raw value is included only when it matches the strict identifier grammar and passes secret detection; otherwise its display value is suppressed. Unsafe raw values never appear in `message`, fields, `cause` or serialization. This still names ordinary stale provider/model IDs as required by doctor.

`BrokenReferenceError` extends the config error taxonomy with stable `code: "broken_reference"`, safe `displayRef`, `kind`, `source`, `reason` (`missing` or `inactive`) and actions `restore`, `switch` and `migrate`. The inventory reads only known config/store files, never environment values, decrypted vault values or arbitrary project/session paths.

## 4. Attempt snapshot and turn credential guard

The outermost same-provider retry loop owns the logical-attempt boundary. For C6, a destination creates its attempt provider once before its retry loop; internal OpenAI-compatible retries receive the same captured endpoint/header/credential state. A different fallback destination creates a new attempt. Profile fallback performs one logical call per destination and preserves any nested C6 attempt boundary.

A turn-scoped credential guard remembers the first accepted revision for each frozen `credentialRef` and quota domain. A later logical call compares its new capture with that revision and throws a typed error with `code: "credential_changed"` and provider classification `auth` before the request when it differs, directing the user to the next turn. It never selects another ref, provider or endpoint. The new endpoint+credential pair is accepted together only at the next turn boundary.

Vault entries carry an opaque random `revision`, replaced on create and rotate; legacy entries receive a safe legacy revision marker that changes on their first rotation. For env, private in-memory comparison associates the first value with a process-local revision without hashing or serializing the secret. The comparison state may live only until turn end. No secret, secret hash or credential revision enters audit, ledger, errors, telemetry or diagnostics.

Codex recaptures source revision and `accountId` at each logical-call boundary. External auth-file changes fail the turn guard rather than silently adopting or ignoring another account. Refresh preserves the captured provider, endpoint, path and `accountId`; if the refreshed access token exposes a conflicting account claim, the request fails as `auth`. The auth file remains read-only and no conditional write is introduced. One logical call performs at most its existing refresh before the request; `auth` is not retried.

## 5. Destructive operations and rollback

Removal preflight returns all known blocking references and simulates the post-removal composition. It denies if a surviving reference would resolve to a different provider, endpoint, credential source/account or revealed layer. Implicit credential deletion cascades are forbidden. Credential removal uses the credential descriptors, including shared refs across global stored profiles and project providers.

TUI and REPL display blockers and request confirmation only when the initial preflight permits removal. After confirmation, an application-level operation performs these steps synchronously, with no intervening `await`: check the owning session and known live account locks again, repeat preflight, append removal intent and conditionally mutate. The second preflight and mutation use the target store lock; participating writers share that lock. Any changed state or unreadable known layer/store/lock produces denial and requires a new confirmation. Doctor's best-effort partial mode is never sufficient for removal.

Each operation has a random non-secret `operationId`. A denial emits `<kind>.remove.denied` without an intent event. A permitted, confirmed operation appends `<kind>.remove.requested` before mutation, then `.failed` or `.completed`; failure to append intent blocks mutation. Mutation is atomic at the target store and a failed mutation appends `.failed` best-effort. If completion auditing fails after commit, the caller receives the distinct `committed_audit_incomplete` result and never retries or restores automatically. No secret backup is created.

Vault deletion is compare-and-delete under the vault lock using credential ID and expected revision. Add/import rollback also requires the exact credential returned by that transaction's `create`, its unchanged revision and its expected active state. It is idempotent and aborts without reactivating another credential if external state changed. Arbitrary or pre-existing refs passed to `discardSecret` are ignored. Explicit removal and transactional rollback remain separate operations.

## 6. Doctor

Doctor reuses the read-only inventory against readable global/project/store layers, including best-effort inspection when effective composition fails but a layer remains parseable. Unreadable or invalid JSON keeps its existing config check; unavailable data is not treated as absence of references.

Each stale entry identifies its source and safe display reference, or marks the value suppressed. The new offline check passes through `sanitizeCheck`, but sanitizer invocation is not the sole defence: safe DTOs are constructed before checks. Tests search for exact opaque canaries in text and JSON output.

## 7. Served model surface

Both session loops collect effective identities returned by primary completions. `runMultiAgentSession` handoffs in the same loop contribute in execution order; A→B→A therefore produces A,B. Auxiliary calls such as compaction and judge, and children created by `spawn_agent`, are excluded and retain only their own ledger identity.

`servedModels: string[]` is propagated explicitly through `runSession`/`runMultiAgentSession`, `RunReport` and `TurnResult`. `RunReport.model` remains the requested base model. Provider/model values are validated against the snapshot and safe identifier rules at collection and again at rendering; an unsafe external value is suppressed, never copied into reports or UI.

REPL status and TUI `/log` show requested and served identities: one served identity in short form and multiple identities in a compact summary, with the full ordered safe list in the log. No live `TurnEvent`, persisted-message or ledger-schema change is required.

## 8. Acceptance tests

| ID | Required RED coverage before production change |
|---|---|
| PL-1 | Reload during attachment approval and during a blocked response/stream; all pre-/post-await helpers retain one snapshot and its audit/ledger destinations. The next turn uses the whole new snapshot. Invalid reload aborts the attempted turn; stale readable config does not fall back. |
| PL-2 | Missing/inactive model and effective orphan stored selection produce safe typed errors and zero fetch calls. Exercise routing/pool/fallback refs, higher-precedence inert selection and ledger-driven resume. Replace tests that characterize orphan fallback. |
| PL-3 | Block both adapter-internal and outer C6 retries while changing env/vault; every same-provider retry retains its snapshot. A changed revision before a later logical call fails before fetch; the next turn accepts the complete new endpoint+credential pair. Cover Codex file/account changes and conflicting refresh claims. |
| PL-4 | Keep retry-after, abort, permission, streamed-token and same-provider matrix tests, including the existing `invalid_request` C6 characterization. |
| PL-5 | TUI/REPL confirmation/refusal, multiple provider/credential blockers, revealed-layer denial and a turn starting between initial preflight and confirmation. Cover lock/audit failures, outcome ordering, `committed_audit_incomplete`, conditional vault deletion and exact opaque-canary absence. |
| PL-5 rollback | Preserve a pre-existing credential; remove only the exact transaction-created unchanged credential; preserve it after external rotation/activation; repeated rollback has no additional effect. |
| PL-6 | Named safe stale references from global/project/store, suppressed opaque IDs, parseable-layer fallback and redacted text/JSON output. |
| PL-7 | Direct, routed and fallback identities; several primary completions preserve order without duplicates; A→B→A handoff; auxiliary/spawned-child exclusion; REPL/TUI rendering and malicious served-model canary suppression. |
| PL-8 | Documentation and existing vault/doctor redaction tests prove no common export path was introduced. |

## 9. Implementation and review constraints

After explicit git approval, rebase the branch on current `main` and preserve the existing PL-4 characterization and ADR-0019 no-export commits. Implement in PL-1 → PL-2 → PL-3 → PL-6 → PL-5 → PL-7 order so each contract lands before its consumers. Documentation-only PL-4/PL-8 verification needs no artificial failing behaviour test.

Use separate `test:` RED and behaviour GREEN commits. Update the lifecycle ADR, D-18 wording where needed, doctor/provider docs and `docs/INDEX.md` in the same PR. Add no runtime dependency and do not change the ledger schema.

The single PR must document a size exception if it exceeds 400 changed lines. Before merge run the full suite, typecheck and diff checks, then obtain fresh security and correctness reviews. A blocking finding cites file/line and a concrete scenario; its fix receives a fresh delta review. Squash only after checks and both reviews pass.
