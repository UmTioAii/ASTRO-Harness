# Workflow

Mandatory summary in `AGENTS.md`. This file holds the detail.

## 1. Issue

- Every change is born from an issue, via the `tarefa` template (live template name, kept verbatim). Exception: a doc typo fix.
- The issue has: goal, testable acceptance criterion, affected invariants (`I-xx`) and phase (`F3`, etc.).
- Project state lives in issues and milestones. Query: `gh issue list --label "fase:F3" --state open`.

## 2. Branch

- `main` is protected. Nobody commits directly to it.
- Name: `<type>/<n>-<slug>`. Types: `feat`, `fix`, `docs`, `test`, `refactor`, `chore`, `ci`.
- One branch for one issue. One PR for one branch.
- Whoever writes code uses a worktree (D-13):
  `git worktree add .worktrees/feat-14-pool -b feat/14-pool-placement origin/main`
- Old branch: `git fetch && git rebase origin/main` before continuing.

## 3. Commits

- Format: `type: imperative summary, up to 72 characters`.
- Message in English. Optional body. Mandatory footer: `Refs #14`. No tool trailer or session link (it exposes history and does not belong in the record). A tool mention only in a PR review, as “Claude Code”, without model or session.
- RED and GREEN in separate commits (`test:` before `feat:`). It makes the TDD evidence easier.
- Never commit: `.env*`, a real `astro.config.json`, `.astro/`, credential files, test output with a secret.

## 4. Pull request

- Title, body and comments in English, in commit format: `feat: provider/model/credential placement`.
- Body via the template. It ends with `Closes #14`, which closes the issue on merge.
- Size: target up to 200 changed lines; ceiling of 400. Above that, split into chained PRs (schema → adapter → CLI). Justified exception in the body.
- Open as a draft while working. Mark "Ready for review" only with green CI and the checklist filled.
- One PR per issue. Do not reuse a PR for another issue.

## 5. Review

- Mandatory and **double** before merge: reviewer A (security) + reviewer B (correctness), in parallel and fresh context. Checklist in `docs/review-checklist.md`.
- The reviewer is not the author: a subagent or new session, receiving the diff and the checklist, without the reasoning that produced the code.
- Verdict as a comment on the PR, on the first line: `Review: APPROVE` or `Review: REQUEST_CHANGES`, followed by numbered items.
- A blocking item requires `file:line` and a concrete failure scenario.
- A security finding always blocks.
- After a fix, the new review covers only the new commit.

## 6. Merge

- Pre-conditions: green CI, **2 `Review: APPROVE` verdicts** on the PR (A security + B correctness — detail in `docs/implementation-guide.md` §5), updated docs, checklist marked.
- Squash merge. The PR title becomes the message, with `(#PR)` at the end.
- Branch deleted automatically after merge (repo configuration).

## 7. After the merge

- No manual step if `Closes #n` is in the body.
- Exception (merge gate, `AGENTS.md`): the tracking issue records the PR, the merge SHA and the revert instruction (`git revert <sha>`) before the next task.
- If the issue had a pending ADR, the ADR enters the same PR, not afterwards.

## 8. GitHub setup (once)

Labels:

```bash
for l in "tipo:feat" "tipo:fix" "tipo:docs" "tipo:test" "tipo:refactor" "tipo:chore" "tipo:ci" \
         "fase:F0" "fase:F1" "fase:F2" "fase:F3" "fase:F4" "fase:F5" "fase:F6" "fase:F7" \
         "risco:seguranca" "bloqueado"; do
  gh label create "$l" --force
done
```

Repository: delete branch after merge and allow squash only.

```bash
gh api -X PATCH repos/UmTioAii/ASTRO-Harness \
  -f delete_branch_on_merge=true \
  -f allow_squash_merge=true -f allow_merge_commit=false -f allow_rebase_merge=false
```

`main` protection (file `.github/branch-protection.json`):

```bash
gh api -X PUT repos/UmTioAii/ASTRO-Harness/branches/main/protection --input .github/branch-protection.json
```

Note: GitHub does not let the author approve their own PR. With a solo account, `required_approving_review_count` stays at `0`, and the mandatory double review is guaranteed by the 2 verdicts on the PR (`Review: APPROVE` from A and from B) and by the rule in this document. When there is a second human reviewer, raise it to `1`. Applied required checks: `test (ubuntu-latest)`, `test (windows-latest)` and `secrets`; `eval`, `coverage`, `audit` and `bench-mock` run on every PR but do not block by protection (`docs/ci.md` §Merge policy).
