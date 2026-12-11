# TUIX rescue roadmap

> Summary: 13 phases in 6 blocks that finish the TUIX visual layer — **completed**: F0–F13 shipped and the rescue was closed with evidence (#898, `4c977a8`). This file is the historical plan; the current TUI state is in `docs/tui-layout.md` and `docs/tui-identity.md`. One issue per phase, one branch per issue, per-block files carry the detail.

| Covers | Does not cover |
|---|---|
| Phase order, dependencies, decisions and the corrected issue map of the TUIX rescue | Per-phase acceptance criteria (in the block files) and the alpha.5 planning set (`docs/alpha.5-roadmap.md`) |

Base code: `origin/main` at `fbed3ab0`. Owner: `src/tui/` and `src/chat/`; the per-block files name the symbols.

## 1. Why

The TUIX data layer (pure timeline, timeline store, turn events, `/log`, verbosity) is implemented and tested. At the base below, the visual layer was half-finished (since shipped by the phases in §3):

| Symptom | Cause | Phase |
|---|---|---|
| Live area has no height cap; a 200-line answer reaches ~206 rows and Ink clears the whole screen every frame | `TimelineZone` joins the `renderTimelineZones` output with no bound (`src/tui/timeline-zones.tsx`), mounted by `src/tui/app.tsx` | F2 |
| Reasoning and answer render twice (thinking box + timeline) | `src/tui/turn.ts` sets `partial`/`reasoningPartial` and the observer feeds the timeline | F3 |
| `TurnEvent` has no answer delta; the answer arrives only by callback | `src/chat/turn-events.ts` | F3 |
| Activity zone is a multi-line box, spec says one line | `src/tui/app.tsx` | F3 |
| Tool results have no container and are clipped to one line | `src/tui/timeline.ts` tool case | F7 |
| User messages have no visual separation | `src/tui/entries.tsx` user case | F8 |
| Hard-coded colors outside the theme | `src/tui/markdown.tsx`, `src/tui/diff-viewer.tsx` | F5 |
| Logo is 3 half-block rows and only renders when the screen is empty | `src/tui/timeline.ts` | F6 |

## 2. Corrected issue map

State verified at base `fbed3ab0`; superseded by the shipped rescue (see summary). During the rescue, `docs/alpha.5-roadmap.md` §6 was not edited (tuix-rescue D6); this table was the record.

| Issue | GitHub state | Code state | Handling |
|---|---|---|---|
| #595 | closed | partial: data layer ready, zone 2 off spec, duplicates, snapshots only at 80 columns | new issue per phase; body links #595 |
| #635 | closed | partial: zones used, old box remains and duplicates | F3 |
| #512 | closed | done: two-sided footer, labels and tokens gone | F12 (#896) |
| #611 | closed | implemented in `src/chat/setup.ts` as plain text | F10; #611 untouched |
| #629 | closed | done: `src/tui/provider-screen.tsx` uses `ProviderWizardForm` | none |
| #679 | closed | store done; UI duplicates | F3 |
| #514 `/log`, #513 error hint, #543 default TUI | closed | implemented | none |
| #650, #661 | closed | out of TUIX scope | owner of the alpha.5 roadmap decides |
| #697 | closed | Windows-only flaky shell abort test | F1 |
| #480 | closed | verified by the closing checklist | F13 (#897) |

Divergence found: `docs/alpha.5-roadmap.md` §6 listed #611, #629, #635, #650 and #661 as open corrections while all five were closed on GitHub. Recorded here, not fixed there during the rescue (tuix-rescue D6); resolved after alpha.5 shipped — §6 now lists all five as closed.

## 3. Phases

| Block | Phase | Goal | Detail |
|---|---|---|---|
| A foundation | F0 | decisions and spec amendment (docs only) | this file + spec edits |
| A foundation | F1 | make the TUI suite reliable before refactoring | `tuix-rescue-foundation.md` |
| B timeline | F2 | cap the live area height | `tuix-rescue-timeline.md` |
| B timeline | F3 | single source during the turn | `tuix-rescue-timeline.md` |
| B timeline | F4 | same rendering while streaming and after the turn | `tuix-rescue-timeline.md` |
| C identity | F5 | theme tokens, no hard-coded color | `tuix-rescue-identity.md` |
| C identity | F6 | 5-row logo lockup | `tuix-rescue-identity.md` |
| D blocks | F7 | tool and command containers | `tuix-rescue-blocks.md` |
| D blocks | F8 | user messages and reasoning shape | `tuix-rescue-blocks.md` |
| E consents | F9 | terms, shell consent and trust in Ink | `tuix-rescue-consents.md` |
| E consents | F10 | setup wizard in Ink (S1b) | `tuix-rescue-consents.md` |
| F polish | F11 | provider color themes | `tuix-rescue-polish.md` |
| F polish | F12 | footer values only, suggestion highlight | `tuix-rescue-polish.md` |
| F polish | F13 | closing checklist with evidence | `tuix-rescue-polish.md` |

## 4. Order

`F0 → F1 → F2 → F3 → F4`; `F5 → F6 → F9 → F10`; `F3` also gates `F7`; `F5` gates `F11` and `F12`; `F13` depends on everything. Critical path: F0, F1, F2, F3, F5, F6, F9, F10, F13.

## 5. Decisions

> Local IDs `D1`–`D6` in this table belong to the tuix-rescue scope — they are not the `D-xx` decisions of `docs/decisions.md`. Inline references elsewhere read `tuix-rescue Dn`.

| ID | Decision | State |
|---|---|---|
| D1 | execution blocks (`run_command`, `write_file`, `edit`, user `!cmd`) may use a bordered container; the user message gets an accent bar and no box | accepted |
| D2 | rename the alpha.5 milestone to "alpha.5 - realignment (governance + TUIX)" | accepted; applied (#899) |
| D3 | do not reopen or close #595, #635, #512, #611, #650, #661; new issues link the originals | accepted |
| D4 | 5-row lockup for logo and wordmark | accepted |
| D5 | hybrid provider palette: the vendor prefix in the picker/footer, the provider id in the provider screen, `tui.json` override and a hash fallback | accepted; palette in `docs/tui-identity.md` |
| D6 | `docs/alpha.5-roadmap.md` stays untouched; corrected states live here | accepted |

tuix-rescue D1 and D4 change `docs/superpowers/specs/2026-11-21-tuix-design.md`; the amendment ships with F0 (#719). tuix-rescue D5 links the spec to the palette and records the table in `docs/tui-identity.md` (#866); F11 implements it.

## 6. Cross-cutting risks

| Risk | Handling |
|---|---|
| Snapshots churn on every visual phase | declare the snapshot cost in the PR body |
| Windows: `fs.watch`, CRLF, conhost, truecolor | TUI tests run on the Windows CI job (#628, #697) |
| Ink mount/unmount before the session (F9, F10) | pseudo-terminal verification with `script` |
| Scope: ~33 test files touched | one PR per phase |

## 7. References

- Specs: `docs/superpowers/specs/2026-11-21-tuix-design.md`, `docs/superpowers/specs/2026-11-21-setup-wizard.md`, `docs/superpowers/specs/2026-11-21-turn-events.md`
- ADR-0035 (timeline contract), ADR-0001 (Ink/React exception), ADR-0019 (vault)
- Docs: `docs/tui-layout.md`, `docs/tui-identity.md` (theme tokens and logo grid, created in F5), `docs/invariants.md`, `docs/review-checklist.md`
- Blocks: `tuix-rescue-foundation.md`, `tuix-rescue-timeline.md`, `tuix-rescue-identity.md`, `tuix-rescue-blocks.md`, `tuix-rescue-consents.md`, `tuix-rescue-polish.md`