# TUIX rescue — block D: timeline blocks

> Summary: F7 gives executing tools and shell commands a bordered container; F8 gives every turn a visible start and the reasoning a fixed shape.

| Covers | Does not cover |
|---|---|
| Phases F7 and F8 of `docs/tuix-rescue-roadmap.md` | Live area cap (F2), single source (F3) which gate F7 |

## F7 — tool and command containers

Symbols: the tool case of the entry renderer in `src/tui/timeline.ts`, the shell case of `src/tui/entries.tsx` (the model to reuse), the body map by `callId` in `src/tui/timeline-store.ts`.

| Item | Rule |
|---|---|
| Container | `run_command`, `write_file`, `edit` and user `!cmd` render inside a border; read tools stay one line |
| Header | `$ command` in full, wrapped, never clipped; status and duration at the end |
| Body | height-capped with one `… N lines above` marker; `ctrl+o` expands the whole body |
| Redaction | the header stays in the one-line pipeline (`sanitizePromptText`) and the body crosses `sanitizeBlockText`, per ADR-0035 (I-03) |

Split: two PRs, first the tool container, then the `!cmd` shell entry and the expansion key.

RED:

1. A 200-character command renders whole inside the container.
2. A 500-line output shows the cap and the marker.
3. A secret in the output is redacted in the expanded block (I-03, ADR-0035).
4. A read tool still renders one line.

Acceptance: tests green; snapshots at 60, 80 and 120.

Risk: medium; history grows, so the cap of F2 is a prerequisite.

## F8 — user messages and reasoning

Symbols: the user case of `src/tui/entries.tsx`, the reasoning case of `src/tui/timeline.ts`.

| Item | Rule |
|---|---|
| User message | accent bar at column 0, bold text, one blank line before the turn; no box (tuix-rescue D1) |
| Reasoning | header `▸ reasoning · 3.2s`, body in muted color, collapsible with `ctrl+t` |
| Absent reasoning | a provider without reasoning emits no line, never a placeholder |

RED: snapshot of a full turn (user, reasoning, tool, answer) with the accent bar always present, and a collapsed reasoning block always carrying its line count.

Acceptance: snapshot approved; `/timeline` and `ctrl+t` keep working.

Risk: low.