# Workstream A — model catalog: execution spec

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development or superpowers:executing-plans to implement task-by-task. Steps use checkbox (`- [ ]`) syntax.

**Goal:** make the model a listable entity, with an effective catalog derived from configuration, global profiles and env, without reading any credential value.

**Architecture:** `PROVIDER_CATALOG` no longer has OpenAI and Ollama and instead has four seeds (NVIDIA, Codex, OpenRouter, OpenAI-compatible template). A new module, `src/model-catalog.ts`, derives `CatalogModel[]` from `EffectiveConfig` and reuses `providerIdentityFor` to assign the source. The picker groups by provider and the CLI gains `astro models list`.

**Tech Stack:** Bun, TypeScript strict, Ink/React (TUI on demand), `bun:test`, `ink-testing-library` (existing devDependency).

**Spec:** workstream A decision from the 2026-11-01 planning; ADR-0007 (pool), ADR-0011 (choice), `docs/providers.md`.

## Global Constraints

- Zero new runtime dependencies (D-02); `ink-testing-library` is already in `package.json:42`.
- Every behavior change starts with a failing test (RED); `bun test` and `bun run typecheck` green before the PR; the RED goes into the PR.
- No credential value is read, echoed or persisted (I-03); only the variable name.
- PR target of 200 lines, ceiling 400; commits `type: summary` with footer `Refs #n`. Docs in Portuguese at the time of this plan; code identifiers in English (the repository is fully English since #606).

## Review Focus

- Same `provider/id` in project and global profile: the project wins and only one line appears.
- Provider prefix (`openai` vs `openai-work`): identity is an exact pair, never a prefix.
- Empty catalog: clear message and exit 0, no crash.
- `disabled` model: listed with status, never hidden.
- Env with sentinel: the value appears neither in text nor in JSON.

## File Structure

- `src/provider/catalog.ts` — wizard seeds.
- `src/model-catalog.ts` (new) — entity, derivation and formatting.
- `src/cli.ts` — `astro models list` command.
- `src/tui/models.ts` and `src/tui/model-picker.tsx` — grouping and render by provider.
- Tests: `provider-catalog`, `provider-wizard`, `model-catalog` (new), `models-cli` (new), `tui-models` (new), `model-picker` (new), `cli-help`.

## Task 1: catalog seeds

**Files:**
- Modify: `src/provider/catalog.ts:16-64`
- Test: `tests/provider-catalog.test.ts`, `tests/provider-wizard.test.ts`

**Interfaces:**
- Produces: `PROVIDER_CATALOG` with exact keys `["nvidia", "codex", "openrouter", "openai-compatible"]`; `openai-compatible` without `baseUrl`, without `credentialRef` and with `models: []`.

- [ ] **Step 1: write the failing test**

```ts
test("the catalog has the four expected entries", () => {
  expect(PROVIDER_CATALOG.map((e) => e.key)).toEqual(["nvidia", "codex", "openrouter", "openai-compatible"]);
});
test("the openai-compatible template pins no endpoint and no key", () => {
  const entry = catalogEntry("openai-compatible");
  expect(entry?.baseUrl).toBeUndefined();
  expect(entry?.credentialRef).toBeUndefined();
  expect(entry?.models).toEqual([]);
});
```

- [ ] **Step 2: run and watch it fail** — `bun test tests/provider-catalog.test.ts` → FAIL on the key list.
- [ ] **Step 3: implement** — remove `openai` and `ollama`; keep `nvidia`, `codex`, `openrouter`; add `openai-compatible` with `quotaDomain: "openai-compatible"`. In the valid-profile test, iterate only entries with `models.length > 0`. In the wizard, replace the `openai` case with `nvidia` (`fakeIO(["nvidia", "NVIDIA Work", "", "", "", "S", "S"])`, baseUrl `https://integrate.api.nvidia.com/v1`, quotaDomain `nvidia`).
- [ ] **Step 4: run and watch it pass** — `bun test tests/provider-catalog.test.ts tests/provider-wizard.test.ts` → PASS.
- [ ] **Step 5: commit** — `git commit -m "feat: seed model catalog with initial providers"`.

## Task 2: model entity

**Files:**
- Create: `src/model-catalog.ts`
- Test: `tests/model-catalog.test.ts`

**Interfaces:**
- Consumes: `EffectiveConfig`, `providerIdentityFor` (`src/provider/profiles.ts:259-277`), `ModelConfig`/`ModelStatus`/`PriceConfig` (`src/config.ts:57-79`).
- Produces: `CatalogModel { ref, provider, id, tags, context, status, source, price? }`; `buildModelCatalog(effective): CatalogModel[]`; `formatModelCatalog(models): string`.

- [ ] **Step 1: write the failing tests** — `tests/model-catalog.test.ts` with project config, global store and `envProfile`, covering:

```ts
test("source is project/global/env", ...);          // proj/p1 → "project"; glob/g1 → "global"; env/e1 → "env"
test("project beats global on the same ref", ...);  // one line, source "project", the project's context
test("identity is an exact pair, not a prefix", ...);  // openai-work/x does not collide with openai/x
test("disabled appears with status", ...);
test("the formatting does not echo an environment value", ...); // env KEY="sentinel-xyz"; output without "sentinel-xyz"
```

- [ ] **Step 2: run and watch it fail** — `bun test tests/model-catalog.test.ts` → FAIL due to missing module.
- [ ] **Step 3: implement** — `ref = `${provider}/${id}``; `source = providerIdentityFor(effective, provider).providerSource`; `status = model.status ?? "active"`; `price = config.pricing?.[ref] ?? model.price`; dedup with `Map` as the guard (the `config.models` list already comes deduplicated by `mergeModels`, with the project winning); sort by `provider` and `id` with exact string comparison. `formatModelCatalog` returns `"no models"` for an empty list and one line per model: `ref · source · status · tags · context · price`.
- [ ] **Step 4: run and watch it pass** — `bun test tests/model-catalog.test.ts` → PASS.
- [ ] **Step 5: commit** — `git commit -m "feat: derive model catalog from effective config"`.

## Task 3: the `astro models list` command

**Files:**
- Modify: `src/cli.ts` (USAGE ~93, `ParsedCommand` ~231, `parseArgs` ~278, dispatch)
- Modify: `src/model-catalog.ts` (`formatSeedList`)
- Test: `tests/models-cli.test.ts` (new), `tests/cli-help.test.ts`

**Interfaces:**
- Consumes: `buildModelCatalog`, `formatModelCatalog`, `formatSeedList`, `loadEffectiveConfig`.
- Produces: `astro models list [--config <path>] [--seeds] [--json]`.

- [ ] **Step 1: write the failing tests**

```ts
test("models list prints models and does not echo a secret", async () => {
  // temporary config with a proj provider and credentialRef SENTINEL_KEY
  // Bun.spawn([process.execPath, entry, "models", "list", "--config", tmp], { env })
  expect(out).toContain("proj/p1");
  expect(out).not.toContain("sentinel-xyz");
});
test("models list --seeds lists the four seeds", ...);
```

In `tests/cli-help.test.ts`, add `expect(out).toContain("astro models")`.

- [ ] **Step 2: run and watch it fail** — `bun test tests/models-cli.test.ts tests/cli-help.test.ts` → FAIL.
- [ ] **Step 3: implement** — add the command to USAGE and to the union; `--seeds` adds `formatSeedList(PROVIDER_CATALOG)`; `--json` prints `JSON.stringify(models, null, 2)`; an empty list prints `formatModelCatalog([])` and returns 0.
- [ ] **Step 4: run and watch it pass** — same tests → PASS.
- [ ] **Step 5: commit** — `git commit -m "feat: add astro models list"`.

## Task 4: grouping in the picker

**Files:**
- Modify: `src/tui/models.ts`, `src/tui/model-picker.tsx:71-82`
- Test: `tests/tui-models.test.ts` (new), `tests/model-picker.test.tsx` (new)

**Interfaces:**
- Produces: `ModelGroup { provider, models }`; `groupModels(models): ModelGroup[]` (providers sorted, internal order preserved).
- Consumes: `ModelOption`, `filterModels`, `orderModels`.

- [ ] **Step 1: write the failing tests** — `groupModels` with two providers and internal order; empty list → `[]`; render with `ink-testing-library` showing `nvidia · 1` as the header.
- [ ] **Step 2: run and watch it fail** — `bun test tests/tui-models.test.ts tests/model-picker.test.tsx` → FAIL.
- [ ] **Step 3: implement** — group by `provider`, sort headers, render `<Text bold>{provider} · {n}</Text>` before the group while keeping the selection index by `ref`. Coordinate with T2 (#63) to avoid conflicting in `model-picker.tsx`.
- [ ] **Step 4: run and watch it pass** — `bun test tests/tui-models.test.ts tests/model-picker.test.tsx tests/tui-last-model.test.ts` → PASS.
- [ ] **Step 5: commit** — `git commit -m "feat: group model picker by provider"`.

## Task 5: documentation

**Files:**
- Modify: `docs/providers.md` (seeds table and commands), `docs/INDEX.md` (the `docs/superpowers/plans/` line)

- [ ] **Step 1: update** — seeds table with NVIDIA, Codex, OpenRouter and OpenAI-compatible; remove OpenAI/Ollama; document `astro models list [--seeds] [--json]`; record that `GET /models` discovery is a separate deliverable.
- [ ] **Step 2: verify** — `bun test tests/cli-help.test.ts` → PASS.
- [ ] **Step 3: commit** — `git commit -m "docs: document model catalog seeds and command"`.

## Done criteria

- `astro models list` lists project, global profile and env models, with source, without reading any credential.
- `astro models list --seeds` lists exactly the four seeds; OpenAI and Ollama do not appear as a seed.
- The picker groups by provider and keeps filter, favorites, recents and selection.
- `bun test` and `bun run typecheck` green; `tests/model-choice*.test.ts` unchanged and green.
- No credential value in stdout, JSON, log or error (sentinel test); `GET /models` discovery, vault (workstream B) and design system (workstream C) are outside this spec.
