# TUIX rescue — block A: foundation

> Summary: F0 closes the decisions and amends the spec; F1 makes the TUI suite reliable before any refactor.

| Covers | Does not cover |
|---|---|
| Phases F0 and F1 of `docs/tuix-rescue-roadmap.md` | Timeline, identity, block, consent and polish phases |

## F0 — decisions and contract

Issue: #719. Docs only, no UI code, no RED.

| Item | File | Change |
|---|---|---|
| D1 exception for execution blocks | `docs/superpowers/specs/2026-11-21-tuix-design.md` §2.2 | bordered container allowed for `run_command`, `write_file`, `edit` and user `!cmd`; user message keeps an accent bar and no box |
| Zone 2 one line | same spec §3 | confirm "one line"; live answer content belongs to the timeline, not to an extra zone |
| Acceptance growth | same spec §10 | snapshots at 120/80/60 for the six states; live area height cap |
| Decisions D1-D6 | `docs/tuix-rescue-roadmap.md` | recorded; D2 flagged for the maintainer; D5 accepted (#866) |
| Corrected issue map | `docs/tuix-rescue-roadmap.md` §2 | replaces the divergent `docs/alpha.5-roadmap.md` §6 (tuix-rescue D6) |

Acceptance: spec amended, decisions recorded, roadmap consistent with GitHub, every new `docs/` file in `docs/INDEX.md`, no file over 150 lines, no issue state changed.

## F1 — TUI test network

Issue: one per finding, linked to #595 and #697. Everything below already fails or hangs today.

| Finding | Location | Fix |
|---|---|---|
| piped stdin test does not force `isTTY`; hangs at the terms prompt in a real terminal | `tests/tui-cli.test.ts` | force `process.stdin.isTTY = false` and `process.stdout.isTTY = false` in the test |
| root user on Linux breaks three tests | `tests/config.test.ts`, `tests/attachment-doctor.test.ts` | skip when `process.getuid?.() === 0` |
| footer tests time out below the `waitFor` default | `tests/tui-app.test.tsx` | align the test timeout with `tests/helpers/wait.ts` and include the last frame in the failure message |
| snapshots exist only at 80 columns | `tests/tui-frame.test.tsx` | add 120 and 60 for the six states of the spec §6 |
| Windows flaky shell abort | `tests/tui-*.test.ts` | stabilize (#697) |

RED: the new 120- and 60-column snapshots fail before they are generated.

Acceptance: `bun test` green on Linux (Windows-only tests excluded) with no root-user failures, and the three findings above covered by a test each.

Risk: medium. New snapshots can expose width bugs that pass today at 80 columns.