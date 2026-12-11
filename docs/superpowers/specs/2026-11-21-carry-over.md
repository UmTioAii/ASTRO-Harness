# P6 — Verified carry-over

> Objective: close the four security and CI gaps that the audit confirmed and that do not belong to any product phase.

- Status: implemented (alpha.5 P6, #605; shipped in #903)
- Date: 2026-11-21
- ADR: no new one; applies I-03, I-04 and D-02
- Depends on: S7 (#604)
- Owner files: `src/vault.ts`, `src/sanitize-external.ts`, `.github/workflows/`

## 1. Items

| Item | Problem | Fix | Acceptance |
|---|---|---|---|
| Vault lock | `src/vault.ts` does read-modify-write without a lock; two processes can lose a key | use `withFileLock` (already used in `audit`, `ledger` and `agent-lock`) on every vault write | two processes writing in parallel preserve both keys; test with two writers |
| Whitespace redaction | `src/sanitize-external.ts:54` redacts the value only up to the first space, leaving the rest visible | redact the whole value, with a test for a value with a space and one with a line break | no fragment of the value survives sanitization |
| `powershell` via PATH | `src/vault.ts:76` resolves `powershell` via PATH, allowing hijack by a planted binary | resolve by absolute system path or refuse when not found | a `powershell.exe` in the `cwd` is not executed |
| Incomplete CI | workflow does not run on tag and does not run `bun audit` | job for the release tag and a blocking `bun audit` step | tag push runs the suite; a known vulnerability fails the CI |

## 2. Rules

- Each item enters with its own RED test; none is fixed "in passing".
- No fix may write a secret to a log, audit or error message (I-03).
- The new lock cannot turn a write failure into a silent loss: the error surfaces,
  classified.

## 3. Phase acceptance

- [ ] The four items have a test that fails before and passes after.
- [ ] `bun test` and `bun run typecheck` green on both OSes.
- [ ] CI runs on tag and `bun audit` fails on a known vulnerability.
- [ ] `docs/security-threat-matrix.md` updated if any vector changes status.

## 4. Out of scope

New attack vectors, full vault review, runtime dependencies.
