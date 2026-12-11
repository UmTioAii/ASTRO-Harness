# PR review checklist

Goal: block merging until every invariant-bearing check passes. Use with the PR diff and the linked issue. Do not use the author's reasoning as a source.

| Covers | Does not cover |
|---|---|
| Blocking checks per PR: secrets, allowlist, paths, RED evidence, CI, size, doc updates | The A/B review reports themselves and the merge mechanics (`docs/workflow.md`) |

## Blocking (any failure = REQUEST_CHANGES)

- [ ] Secret: no key, token or credential value in the diff, in a test, log, audit, ledger or error message (I-03).
- [ ] Allowlist: a new or changed tool only runs if it is on the allowlist; nothing runs by default (I-01).
- [ ] Path: file read and write go through confinement; a test covers `..` and symlink (I-11).
- [ ] The user prompt does not appear in audit or ledger; only `taskHash`.
- [ ] A RED test exists and was recorded in the PR, or the justification for its absence is in the body.
- [ ] `bun test` and `bun run typecheck` pass in CI.
- [ ] Linked issue with `Closes #n` and the acceptance criterion met.

## Non-blocking (become a numbered suggestion)

- [ ] Function name and type describe what they do.
- [ ] A new error is classified according to the D-18 taxonomy, not with a generic `Error`.
- [ ] Edge case without a test (retry with `Retry-After`, `costUsd: null`, timeout, large file).
- [ ] `as` instead of a type check.
- [ ] New dependency: pinned at an exact version and with an ADR.

## Documentation

- [ ] Affected doc updated in the same PR.
- [ ] A new file in `docs/` is in `docs/INDEX.md`.
- [ ] No information duplicated from another file; linked instead of copied.
- [ ] References by ID (`D-xx`, `I-xx`, `#n`), not by line.

## Size

- [ ] Diff up to 400 lines, or a justified exception in the body.
- [ ] One subject per PR.

## Verdict format

```
Review: REQUEST_CHANGES

1. [blocking] src/tools/run-command.ts:42 — `env` inherits the whole `process.env`; with `~/.codex/auth.json` the content is readable via `cat`. Scenario: the model calls run_command with "cat ~/.codex/auth.json". Fix: sanitized env.
2. [suggestion] tests/session.test.ts — missing maxSteps = 0 case.
```

Without an item with a concrete scenario, the verdict is `APPROVE` with suggestions.