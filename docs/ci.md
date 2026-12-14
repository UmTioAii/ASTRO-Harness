# CI (GitHub Actions)

Summary: jobs that run on every PR, runner prerequisites and local equivalent; green CI is a merge precondition (`docs/workflow.md` §6).

| Covers | Does not cover |
|---|---|
| Jobs, runner prerequisites, local equivalent, merge policy | Billing and repository secrets on GitHub |

## Jobs (`.github/workflows/ci.yml`)

| Job | Runner | What it does | Local equivalent |
|---|---|---|---|
| `test` | ubuntu-latest + windows-latest | `bun install --frozen-lockfile`, `bun run typecheck`, `bun test --timeout 20000` | the same commands |
| `audit` | ubuntu-latest | `bun install --frozen-lockfile` + `bun audit`; any advisory fails it | `bun audit` |
| `eval` | ubuntu-latest | `bun src/cli.ts eval --threshold 0.85 --report eval-report.json` (mock) | same |
| `coverage` | ubuntu-latest | `bun test --coverage --coverage-reporter=lcov` + `scripts/coverage-gate.ts` (total and each C1–C4 slice with records ≥ 80%) | `bun run test:coverage` |
| `bench-mock` | ubuntu-latest + windows-latest × `nvidia`/`openrouter` filter | `bun test tests/bench.test.ts -t "filtro do CI matrix restringe o bench com mocks: <filtro>"` (live test title, kept verbatim) with mock providers; not required | same |
| `secrets` | ubuntu-latest | gitleaks on the history | — |

The `test` matrix runs on both OSes on purpose: there are win32-specific (paths, Bun stdout quirk) and Linux-specific (POSIX, Docker) regressions.

Every job in `ci.yml` declares `timeout-minutes` (`test` 30 — windows normally lands ~15m; `coverage` 10 — normally ~2–3m; the cheap jobs 10), so an intermittent hang such as the fake-TTY subagent e2e (#983) fails the job fast instead of burning runner time until the suite ends. The contract is enforced by `tests/docs-entry.test.ts` ("every job in ci.yml declares timeout-minutes"); `bench.yml` and `packed-smoke.yml` already carry their own.

## Triggers and runner cost

| Workflow | Fires on | Cost |
|---|---|---|
| `ci.yml` | every PR, push on `main` and release tag `v*` (the same jobs, without a parallel workflow or removed coverage) | `test` on 2 OSes + `coverage`, `eval`, `audit`, `bench-mock` and `secrets` on 1 OS |
| `packed-smoke.yml` | manual (`workflow_dispatch`) and nightly | 1 ubuntu, ~2 min and registry; never on PR; unique coverage: the packed npm install and the installed TUI booting against the loopback mock, which no other job and not the local smoke exercises in CI (Windows local-only, `docs/release.md` §5) |
| `bench.yml` | manual and nightly with `BENCH_NIGHTLY=true` opt-in | 1 ubuntu, real provider quota; never on PR; filter in `docs/eval.md` |

### Coverage gate: header contract

`bun run test:coverage` equals `bun test --coverage --coverage-reporter=lcov && bun scripts/coverage-gate.ts --file coverage/lcov.info --threshold 0.8 --slice-threshold 0.8`. Flags, slice map and how to add a slice: the header of `scripts/coverage-gate.ts`.

- `--threshold` (default 0.8) decides by line and function totals; `--slice-threshold` (helper default 0.8) decides per C1–C4 slice.
- Without `--slice-threshold` the per-slice report is **informative** and does not change the exit code.
- A slice with `files > 0` fails if lines or functions fall below the threshold; a slice without records — and a metric without records — is `n/a` and does not fail.
- `unmapped` is never a gate: a file outside the map does not bring the job down.
- Exit code: `0` only with total and slices approved; `1` below the threshold, missing lcov/without metrics or invalid flag.

## Prerequisites and conditional behavior

- **Docker**: only used when `docker info` responds with a **Linux** engine (`OSTYPE=linux`). Windows containers and no daemon → clear sandbox refusal, without downgrade. Sandbox tests have a 60s timeout (pull + four runs).
- **LSP**: uses `typescript/unstable/async` (streams), compatible with Bun on Linux and Windows. The sync channel depended on `stdout._handle.fd`, unavailable on Bun/POSIX (#140).
- **Skill**: the `run_command` test does not depend on the host `PATH`; the run `env` is the child environment.

## Merge policy

Applied configuration record (#748): `.github/branch-protection.json` is the applied `main` protection (applied per `docs/workflow.md` §8) — the three required checks below, `dismiss_stale_reviews` and `required_linear_history` are live settings, not a dead record. The double review is enforced by the 2 verdicts, since `required_approving_review_count` is `0` for a solo account.

- A PR only enters with green `test` on **both** systems and green `secrets` — the three required checks of branch protection (`.github/branch-protection.json`) — plus green `eval`, `coverage` and `audit` by the project rule, and **2 `Review: APPROVE` verdicts** on the PR (A security + B correctness) (`docs/workflow.md` §6). `bench-mock` runs on every PR and does not block.
- Do not use `--admin` to bypass a red check. An exception for an external cause (billing, runner) is recorded in the PR with a justification and a fix issue.
- Intermittent failure: re-run the job; if it repeats, open an issue with the run link.

## Local release gate (#230)

`bun run release:check` runs typecheck, `bun test`, build, smoke, `npm pack`, installs the tarball in a temporary directory, checks the `@umtioai/astro-harness` identity and runs the local `astro` (`<temp>/node_modules/.bin/astro[.cmd]`) with `--help`. `--skip-tests` skips typecheck/test; `--json` prints a stable summary. The gate never publishes and fails closed at the first step with an error.

- **Local binary**: a global `astro` on the PATH does not satisfy the step; if the installed `.bin` does not exist, the gate fails.
- **`npm install <tarball>`**: the package under test is local, but `ink`, `react` and `bun` still come from the registry. We do not use `--ignore-scripts`: the `bun` package's postinstall materializes the binary, and even with scripts blocked (allow-scripts restricted in `HOME/.npmrc`) the launcher uses the real binary from the `@oven/bun-<os>-<cpu>` platform package (#561); the npm environment is sanitized, but full HOME/`.npmrc` isolation is a residual.
- **Signals**: `SIGINT`/`SIGTERM` clean up on a best-effort basis; `kill -9`/hard kill may leave `astro-release-check-*` in temp.
- **Unknown argument**: with `--json`, the usage error still goes to human stderr and exits 2; no JSON summary is emitted.
- The TUI and provider setup remain manual (`astro`).

## References

#140 (green CI), #230 (release gate), `.github/workflows/ci.yml`, `docs/workflow.md` §6, `docs/review-checklist.md`.