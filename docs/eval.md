# Eval and provider bench

Goal: how `astro eval` and `astro bench` measure quality and performance, with focus on the bench success rate and the provider/model filters.

| Covers | Does not cover |
|---|---|
| `eval` (mock gate), `bench` (real providers), success rate, `--models` filter, outputs and CI scheduling | The content of the golden cases, merge policy (`docs/ci.md`) and model rotation decisions |

## Commands

| Command | What it does | Output |
|---|---|---|
| `bun src/cli.ts eval --threshold 0.85` | Runs the golden dataset in mock mode and compares with the baseline | `eval-report.json`; exit 1 below the threshold or on regression |
| `bun src/cli.ts bench --models <filtro> --runs <n> [--require-filter]` | Measures each model with the same prompt suite | `eval/bench-<data>.{json,md}` |

- `eval`: deterministic, no real provider; it is the regression gate in CI.
- `bench`: calls real providers and consumes quota; it never runs on PR.

## Bench

### Metrics

| Metric | Definition |
|---|---|
| `successRate` | `completed / total`; `completed` are the calls that returned a response |
| `completed`, `total` | Completed and attempted calls (`runs` × suite prompts) |
| `latencyMs` | `min`, `p50`, `p95` and `max` of completed calls only |
| `tokensInAvg`, `tokensOutAvg` | Average per completed call |
| `tokensPerSec` | Output tokens divided by the average latency |
| `costPer1kOutUsd` | Output price per 1k tokens; `null` without `price.verificado` |
| `ttftMs` | `null` — the `Provider` contract exposes streaming (`onToken`, T3), but `bench` does not consume the delta channel yet, so TTFT is not measured |

- One prompt failing does not interrupt the suite: it enters `successRate` and stays out of latency and tokens.
- The error text does not enter the JSON/Markdown report (I-03).
- If no prompt completes, `benchModel` propagates the provider error and no report is written.
- The Markdown brings `Success` per model (`80% (4/5)`) and `Aggregated success: N% (completed/total)`.
- The report's `summary` brings `fastest` (lowest p50), `cheapest` (lowest cost/1k out; ignores `null`) and `highestSuccessRate`; a tie stays with the first result and an empty list returns `null` for all three.
- The report JSON uses `schema: 2`; v1 had no `successRate`, `completed`, `total` or `summary`.
- A v1 report (without `successRate`/`completed`/`total`/`summary`) renders `n/d` in those fields; no success rate winner is inferred.

### Provider/model filter

`--models` accepts comma-separated terms. A term without `/` matches the exact provider; a term with `/` is a `provider/model` substring. An empty, absent or spaces/commas-only filter selects all active models.

| Filter | Selects |
|---|---|
| `nvidia` | Models whose provider is exactly `nvidia` (it does not catch another provider's id) |
| `openrouter/llama` | Models of `openrouter` whose id contains `llama` |
| `/llama` | Any provider whose id contains `llama` |
| `nvidia,openrouter` | Union of the two providers |

The same rule lives in `filterModels`/`selectBenchModels` (`src/eval/bench.ts`): the CLI uses `selectBenchModels`, and tests and matrix use the same predicate. `--require-filter` (used in the nightly) fails when the filter has no alphanumeric term or when the selection covers all active models.

## CI

`bench.yml`:

- Manual: `workflow_dispatch` with the `models` (filter) and `runs` (repetitions) inputs; without `models` it runs all active models.
- Optional nightly: `schedule` at 03:00 UTC; the job only runs with the `BENCH_NIGHTLY=true` repository variable.
- In the nightly, the filter comes from the `BENCH_MODELS` variable, in the same `--models` syntax; the job uses `--require-filter` and fails if the filter does not cut the record (empty, spaces/commas only, `/` or a union covering everything), instead of running all models against real quota.
- `NVIDIA_API_KEY` and `OPENROUTER_API_KEY` only exist in that workflow; a PR never receives a real provider.

`ci.yml`:

- `eval` is a merge gate (`docs/ci.md`), not a branch-protection required check: it runs on Ubuntu with threshold 0.85 and a mock golden dataset.
- `bench-mock` runs the OS × filter (`nvidia`, `openrouter`) matrix; each leg runs the corresponding filter case via `-t`, without provider quota.

## References

#59, F5-4, I-03, `docs/ci.md`, `docs/roadmap-complementar.md`.