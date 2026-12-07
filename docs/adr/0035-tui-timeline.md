# ADR-0035: TUI timeline contract shared with turn events

- Status: accepted; Date: 2026-11-23; Issue: #595
- Owner files: `src/tui/timeline.ts` (contract and pure renderer), `src/chat/turn-events.ts` (event source)
- Related: ADR-0020, I-03, `docs/superpowers/specs/2026-11-21-tuix-design.md` §4–7, `docs/superpowers/specs/2026-11-21-turn-events.md` §3
## Context

The TUIX spec defines a four-zone continuous-flow screen and S5a (#600) already emits a causal turn-event stream. Both describe the same timeline, so the shape of an entry, its ordering and its redaction cannot live in two places. The screen must also be testable without Ink: a pure function from conversation state to lines.

## Decision

| Topic | Contract |
|---|---|
| Ownership | `src/tui/timeline.ts` owns entry types, layout bands and pure rendering. `src/chat/turn-events.ts` owns event delivery; it never renders. |
| Entries | `reasoning {text, durationMs?}`, `tool {callId, name, arguments, status, durationMs?}`, `answer {markdown}`, `question {id, header, question, options, multiple, answers, resolved}`, `error {message, hint?}`, `notice {message}`. A tool entry carries no `isError` or `resultKey`; `status` is its only completion field. |
| Question entry | `question` opens one entry per id with `answers: []` and `resolved: false`, pinned (priority 0). `question.end` stores the chosen labels and sets `resolved: true`; an unmatched end changes nothing. A pending entry renders the header, the question, every option and `unanswered`; a resolved entry renders the header, the question and one `→ labels` line (`→ Unanswered` when empty) and never repeats the option list (Q5, #841). A dismissal is `resolved: true` with empty answers (I-19). |
| Event mapping | `tool.start` opens a `running` tool entry with `callId`; `tool.end` sets `status = isError ? "failed" : "ok"` and `durationMs`, keeping the same `callId`; the body is stored under that `callId` (never under `resultKey`), so `ctrl+o` expands the right entry. `reasoning` appends a collapsed reasoning entry with the already-sanitized text and no duration or payload. `reasoning.delta` grows only the current completion's live reasoning entry (`round.start` resets that flag); the final `reasoning` block replaces it, so one entry remains per completion. `answer.delta` grows one live answer entry per completion (`round.start` restarts it) and `complete` drops it, because the session commits the final answer itself (#729). `turn.end` sets the turn status and marks every `running` entry `failed`; `round.start` orders only and is never rendered. |
| One source per content | The live answer and the live reasoning exist only as timeline entries: no separate box duplicates them (#729). Zone 2 is the state line (`▸ thinking` before the turn produces content, `▸ responding` while the answer streams), never a multi-line block. |
| Ordering | Causal and append-only. `TurnEventStream` buffers a late event; an entry changing status never reflows the lines above it. |
| Labels | Derived at render time from name and arguments (`read_file src/a.ts`, `command: bun test`, `edit src/a.ts (+2 −1)`); an unknown tool falls back to its name. Labels are not stored. |
| Counters | No rendered state contains a step, round or tool counter. Durations (`420ms`, `4s`) and a cost, shown only when the price is known, are allowed; durations are hidden below 80 columns. |
| Redaction | Every dynamic string crosses `sanitizePromptText` before width measurement (I-03). Block content (answers, expanded output, reasoning) uses `sanitizeBlockText`: ANSI removed first, `redactSecrets` over the whole text (a PEM spans lines), then each line sanitized, keeping indentation; a reasoning block is capped at `MAX_REASONING_CHARS` (16k code points) with a `…` marker. One-line fields collapse whitespace. |
| Purity | `renderTimeline(view, width) => string[]` and `renderTimelineZones` for the four zones have no Ink import, no TTY and no I/O; time, cost and the available height arrive as data. Ink zones only join the lines. |
| Live-area cap | `renderTimelineZones(view, width, maxLiveRows)` clips the live body to `maxLiveRows`, keeping the last lines and prefixing one `… N lines above` marker (#726). The height is data supplied by the app (`liveAreaBudget`), which prices every chrome term in wrapped rows (`estimateRows`): the composer box, the status line, the toasts, the committed `<Static>` scrollback and the thinking box. Committed scrollback is never clipped and the empty-state wordmark keeps its full height. |
| Pinned lines | The cap never clips a failed tool, its result body, an error, its hint or a notice: `renderTimeline` emits a flag per line from the entry that produced it, and `capLiveLines` keeps those lines first, counting the rest in the marker. When the pinned lines alone exceed the budget the oldest are dropped and counted, so the body never outgrows the viewport (I-11: a refusal stays visible). |
| Width | 120+: 100-column cap with a 2-column margin; 80–119: full width; 60–79: 2-column indent, no durations, last model segment; below 60: no indent and the `ASTRO` wordmark. The pure renderer clips so no line exceeds the supplied width in display columns: East-Asian-Ambiguous glyphs count two, the conservative convention. The composer is padded by Ink instead, and Ink measures those glyphs as one column (`string-width`), so a fully padded composer row can measure one over in display columns. That is invisible where the terminal draws them narrow; on a terminal configured ambiguous-wide the row wraps, which is the residual behind #751. |
| Expansion | Collapsed by default. `ctrl+o` reveals tool bodies by `callId`; `ctrl+t` reveals reasoning. A provider without reasoning emits no line, never a placeholder. Both act on the live turn only: committed `<Static>` scrollback is immutable and keeps the state it was printed with. |
| Verbosity | `view.verbosity` (`minimal | standard | full`) is switched at runtime by `/timeline` and persisted in the project `tui.json` (#679): `minimal` hides reasoning/tool lines and the thinking body, `standard` keeps the collapsed default, `full` expands reasoning and tool bodies. |
| States | `empty`, `thinking`, `streaming`, `approval`, `error`, `done` own zones 2–3; zone 4 (`model · mode · cost`) is always last; until the Ink header is removed, the footer keeps `place · tokens · cost · budget · mode` and omits the model. Approval replaces the composer line while the timeline stays above it. |
| Reuse | `markdown.tsx`, `diff-viewer.tsx` and the keybinding contracts keep theirs; the pure renderer emits plain text and Ink applies styling. `banner.tsx` is removed by the Ink slice, not here. |

## Consequences

- One contract: `callId` is the identity from `tool.start` through `tool.end` and the body map, and `status` is `running` until `tool.end` maps `isError` to `ok`/`failed`.
- The renderer is testable at every width without a terminal; snapshots pin the six states at 120/80/60 and a property test covers 40–200.
- Styling, live wiring, expansion keys, approval focus, `banner.tsx` removal and `app.tsx` size stay in the Ink slice (#635).
- `ctrl+o`/`ctrl+t` are live flags applied when a line is printed: committed `<Static>` lines keep the expansion state they were printed with and are never rewritten (docs/tui-layout.md §Expansions, #595).
