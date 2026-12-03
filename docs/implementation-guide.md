# Implementation guide for agents (LLM)

> Goal: a new session implements an issue from scratch to merge without asking for instructions; it covers TDD, flow, double review and code patterns.

| Covers | Does not cover |
|---|---|
| How to implement an issue `#n` end to end: branch, TDD, PR, double review, merge | Architectural decisions (in `docs/decisions.md` and `docs/adr/`) and invariants (in `docs/invariants.md`) |

Read in order: `AGENTS.md` → this guide → `docs/workflow.md` (detail) → `docs/review-checklist.md` (if reviewing).

## 1. Before starting

| Step | Command/action | Rule |
|-------|--------------|-------|
| 1. Issue | `gh issue view n --repo UmTioAii/ASTRO-Harness` | Every change has an issue with a testable acceptance criterion. If there is none, create one first. |
| 2. Local state | `bun install --frozen-lockfile && bun test && bun run typecheck` | Green base before touching anything. |
| 3. Worktree | `git worktree add .worktrees/<tipo>-<n>-<slug> -b <tipo>/<n>-<slug> origin/main` | Never commit directly to `main`. One branch per issue. |
| 4. Base docs | read `docs/INDEX.md`, open only the doc the issue cites | Do not read all of `docs/`. |

## 2. Mandatory TDD (every behavior change)

| Order | Commit | What to do |
|-------|--------|-------------|
| 1 | `test: ...` (RED) | Write the failing test. Run: `bun test <file>` → **expected FAIL**. Commit only the test. |
| 2 | `feat: ...` or `fix: ...` (GREEN) | Implement the minimum to pass. Run: `bun test` → **PASS** + `bun run typecheck` → no errors. Commit. |
| 3 | PR | The RED goes in the PR description (the "TDD evidence" section of the template (the real heading in `.github/pull_request_template.md`)). |

Rules:
- RED and GREEN in **separate commits** (`test:` before `feat:`/`fix:`).
- If the change is doc/config only without behavior, RED does not apply; justify it in the PR body.
- `bun test` and `bun run typecheck` green **before** marking the PR as ready.

## 3. Commits

| Rule | Example |
|-------|---------|
| Format `tipo: summary` (imperative, ≤72 chars, English) | `feat: scope permission grants to once or session` |
| Mandatory footer `Refs #n` | `Refs #305` |
| Types: `feat`, `fix`, `docs`, `test`, `refactor`, `chore`, `ci` | — |
| Never commit `.env*`, a real `astro.config.json`, `.astro/`, credentials, test output with a secret | — |
| No tool/session mention in the commit/PR (`AGENTS.md` rule) | — |

> With the ADR-0027 sandbox, the agent runs neither `git` nor `gh`: creating a worktree, committing, opening the PR and `bun install` are the user's on the host. Verification (`bun test`, `bun run typecheck`) runs in the sandbox, whose image carries only the toolchain and the dependencies — the code comes from the cwd mount.

## 4. PR

| Step | Action |
|-------|------|
| Open as a **draft** | `gh pr create --draft --fill` using the `.github/pull_request_template.md` template |
| Body | `Closes #n` at the end; TDD section with RED/GREEN; touched invariants (`I-xx`); checklist marked |
| Size | target ≤200 changed lines, ceiling 400. Above: split into chained PRs |
| Ready | only with green CI (`test` on both OSes + `eval` + `secrets`) and the checklist filled |

## 5. Mandatory double review (2 agents in parallel, fresh context)

No PR enters `main` without **two** verdicts on the PR itself.

| Reviewer | Lens | Focus | Blocks? |
|---------|-------|------|-----------|
| **A — Security** | `risco:seguranca` | I-03 (secret anywhere), I-01 (allowlist bypass), I-11 (path/symlink/sandbox escape), leak into log/audit/ledger/error/prompt | **Always** |
| **B — Correctness** | contract and tests | issue acceptance criteria, types, edge cases (timeout, retry, large file, `costUsd: null`), updated docs, diff ≤400 lines | Yes, if a blocking finding |

Verdict format (first line of the comment on the PR):

```
Review: APPROVE
1. [suggestion] src/foo.ts:42 — ...
```

or

```
Review: REQUEST_CHANGES
1. [blocking] src/tools/run-command.ts:42 — `env` inherits `process.env`; scenario: the model calls `cat ~/.codex/auth.json`. Fix: sanitized env.
2. [suggestion] tests/session.test.ts — missing maxSteps = 0 case.
```

Rules:
- The reviewer receives **only the diff + checklist + issue**, not the author's reasoning.
- A blocking finding requires `file:line` + a concrete failure scenario. Without it, it is a suggestion.
- A security finding **always blocks**, even without a scenario.
- After a fix, the new review covers **only the new commit**.

## 6. Merge

| Precondition | Verification |
|--------------|-------------|
| Green CI | `test` (Linux + Windows), `eval`, `secrets` |
| 2 approvals | `Review: APPROVE` from both reviewers on the PR |
| Docs | affected docs in the same PR; a new file in `docs/` enters `docs/INDEX.md` |
| Merge | **squash merge** only. Branch deleted automatically. `main` never receives a direct commit. |

## 7. Code patterns (TypeScript + Bun)

| Rule | Example |
|-------|---------|
| Strict TypeScript; `bun run typecheck` with no errors | `tsconfig.json` strict |
| Zero runtime dependencies (D-02); exception only with an ADR | `import ... from "node:fs"` |
| English everywhere: identifiers, comments, UI strings and error messages (Portuguese only in chat) | `resolveWithin(cwd, path)` |
| Tests mirror `src/` in `tests/` | `src/tools/paths.ts` → `tests/tools.test.ts` |
| Classified error, never a generic `Error` | `throw new ProviderError("outage", ...)` (D-18) |
| Secret only via `credentialRef`/vault; never in code, test, log (I-03) | `env[cfg.credentialRef]` |
| File path confined to the `cwd` (I-11) | `resolveWithin(cwd, p)` in every FS tool |
| A tool outside the allowlist does not run (I-01) | `ToolExecutor` validates `allow` |
| Every file write generates a sanitized audit event (I-16) | `auditor.append({ tipo: "tool.call", ... })` (`tipo` is a live field name, kept verbatim) |
| Behavior changed → update the affected doc in the same PR | `docs/providers.md` |

## 8. Quick checklist before opening the PR

- [ ] Issue `#n` exists and has a testable acceptance criterion
- [ ] Branch `<tipo>/<n>-<slug>` created in a worktree from an updated `main`
- [ ] RED committed before GREEN (`test:` before `feat:`/`fix:`)
- [ ] `bun test` green · `bun run typecheck` green
- [ ] PR with `Closes #n`, RED in the body, invariants listed
- [ ] Diff ≤400 lines (target 200)
- [ ] 2 reviewers requested (A security, B correctness) in fresh context
- [ ] Docs updated; a new doc in `docs/` is in the `INDEX.md`

## 9. What NOT to do

| Do not | Why |
|-----|---------|
| Direct commit on `main` | branch protection; squash merge only (D-16) |
| PR without an issue | traceability; state lives in issues/milestones |
| GREEN without RED | it breaks the TDD evidence |
| One reviewer only | project rule: 2 lenses (security + correctness) |
| Secret in the diff/test/log | I-03; gitleaks in CI blocks |
| New runtime dependency without an ADR | D-02 |
| Project state file (`progress.md`) | state lives in issues and milestones |
| Read all of `docs/` | token cost; use `docs/INDEX.md` |
