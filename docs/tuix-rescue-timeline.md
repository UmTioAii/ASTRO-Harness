# TUIX rescue — block B: timeline

> Summary: F2 caps the live area height, F3 makes one source per content, F4 gives the answer the same shape while streaming and after the turn.

| Covers | Does not cover |
|---|---|
| Phases F2, F3 and F4 of `docs/tuix-rescue-roadmap.md` | Theme tokens (F5), tool containers (F7) |

Order: F2 before F3; F3 gates F4 and F7.

## F2 — live area height cap

Symbol: `renderTimelineZones` in `src/tui/timeline.ts`, the live area join in `src/tui/app.tsx`.

| Item | Rule |
|---|---|
| Cap | live reasoning and answer show the last N rows, N = terminal rows minus the reserve for composer, footer and toasts |
| Marker | a clipped block carries one marker, `… N lines above` (the same marker F7 uses for a tool body), never one per line |
| No contract change | `renderTimeline(view, width)` stays pure; the cap takes the available height as data, not a TTY read |
| New helper | `frameOverflowsViewport(lines, rows)` in `src/tui/stream.ts`, declared here so RED #2 has an owner |

RED:

1. Live area built from 300 reasoning lines has height <= rows - reserve, measured through `renderTimelineZones`.
2. A simulated stream of 300 deltas produces zero frames where `frameOverflowsViewport` reports overflow.

Acceptance: both green; 200 reasoning lines with rows = 40 stay under 40 rows in the live area.

Risk: medium; it changes what the user sees while the answer arrives. The marker is mandatory.

## F3 — single source during the turn

Symbols: `TurnEvent` in `src/chat/turn-events.ts`, the observer and the `liveTimeline` field in `src/tui/turn.ts` (typed by `TimelineTurnStore` from `src/tui/timeline-store.ts`), the thinking box in `src/tui/app.tsx`.

| Item | Change |
|---|---|
| New event | `{ kind: "answer.delta"; turnId; text; at }` on `TurnEvent`, emitted at the same point where the provider delta callback fires today |
| Store | `answer.delta` appends to the live answer entry; the committed answer keeps `markdown` |
| Box | the "pensando…" box is deleted; `partial` and `reasoningPartial` stop feeding the render path |
| Zone 2 | exactly one line: `▸ thinking · 3.2s` or `▸ responding`; no multi-line box in any busy state |

RED:

1. A reasoning delta appears in exactly one position of the rendered output.
2. With `thinkingCollapsed` true, the streaming answer stays visible.
3. Zone 2 renders exactly one line in every busy state.

Split: two PRs, first the event and store plumbing, second the box removal and the one-line zone 2.

Acceptance: the three tests green; no multi-line box remains in the live path.

Risk: high; it touches the event path and the point where the sink is used. Runs after F2.

## F4 — same rendering while streaming and after the turn

Symbols: `answerLines` in `src/tui/timeline.ts`, `src/tui/markdown.tsx`, `src/tui/entries.tsx`.

| Item | Change |
|---|---|
| Live answer | rendered by the same renderer as the committed answer, with a tail window for the cap of F2 |
| Dead code | `answerLines` leaves the live path; it survives only for tests or is deleted |

RED: for an answer with bold, a heading and code, the rendered stream at the last delta equals the rendered output after the commit.

Acceptance: the equality test green and `answerLines` unused outside tests.

Risk: low to medium; existing snapshots move.