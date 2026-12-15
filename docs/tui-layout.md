# TUI layout

Four continuous-flow zones: identity only in the empty state, an append-only conversation, a stable composer and a status footer (#595, ADR-0035).

Owner files: `src/tui/timeline.ts` (pure renderer and zones), `src/tui/app.tsx` (composition), `src/tui/screens.tsx` (full-screen screens), `src/tui/keys.ts` (composer keys).

## Zones

| Zone | Contents | When |
|---|---|---|
| 1 identity | 5-row lockup (`ASTRO` word below 60 columns) | Empty state only: no live turn and every entry is `info` |
| 2 timeline | user bar, reasoning, tools, answer, errors, notices | Append-only history plus the live turn |
| 3 composer | input box with `❯`, approval takeover, hint, completions | Always the line above the footer |
| 4 status | left `provider · model · folder`; middle hint, right `cost · budget · mode`; one row at ≥100 columns, the hint on its own second row below (#914) | Always last |

- Zone 2 never shows a step, round or tool counter (#594). Durations (`420ms`, `4s`) and a curated cost are allowed.
- The timeline draws `<indent>▌ <prompt>`; the committed user entry uses `▌ ` at column 0 in `userBar`, bold, with one blank line before the turn and no box (tuix-rescue D1). Reasoning keeps `▸ reasoning · 3.2s`, the body in `reasoning` when expanded, and emits no line when the provider has none (F8).
- #915: a dim `─` divider opens each turn (live and committed paths alike), drawn by the pure renderer before the user bar and built in display columns so `displayWidth <= width` holds at every width. Row spans come from `renderTimelineSpans` (`{start,end,token}[]` parallel to the lines; `renderTimeline` keeps plain strings): tool borders/headers and one-line tools take `toolBar`, tool bodies take `success`/`error` by status (running: `toolBar`), the user bar takes `userBar`, the divider takes the `divider` token, expanded reasoning keeps its `reasoning` span. The Ink zones map spans to `ThemeColors` tokens; after the live-area cap the spans are dropped exactly like `reasoningRows` (#726).
- **Live-area cap (#726, #784).** The live body is clipped to the rows left after the chrome this screen draws in the **dynamic frame**, priced in wrapped rows: the composer box (`COMPOSER_ROWS`, plus the input and completion rows, or the wrapped approval question), the status line, the toasts, the queue notice, the hidden-history marker (since #908 rendered by the `<Static>`-owning component `AppFrame` as the first live line, not as a `<Static>` item), the wrapped mode banner and the question panel (`questionPanelRows`, including its free-text editor row). Since #912 the panel itself windows its content rows to the row budget the chrome leaves it — a cursor-following `listWindow` with `… N above` / `… N below` markers that count toward the budget, so the cursor is always visible and 20 options at 80x24 keep the frame inside the viewport. The committed `<Static>` scrollback is terminal scrollback and is never priced: Ink bounds only the dynamic frame by the viewport, so a long session never shrinks the live zone. The last lines stay and one `… N lines above` marker reports the hidden ones, but a failed tool, its result body, an error, its hint and a notice are never clipped. Contract, marker and pin priority live in ADR-0035; the committed `<Static>` scrollback is never clipped and the empty-state wordmark keeps its full height. When the dynamic chrome alone fills the viewport the live zone is dropped. A dynamic frame taller than the viewport is a bug: Ink clears the screen on every frame, and `tests/tui-live-area.test.tsx` asserts it at 120x24, 80x24, 120x40 and 80x40.
- The tool glyph is `▸` running, `✓` ok, `✗` failed, and changes in place; lines above never reflow.
- Consent screens (F9): terms, shell risk and folder trust render in one Ink screen with the 5-row logo and the theme tokens; `/terms` reopens the terms report in the same screen.
- First run (F10): the S1b setup renders in Ink with the same theme tokens before the session; the CLI `astro setup` keeps the readline IO.
- Executing tools (`run_command`, `write_file`, `edit`) draw a rounded container (F7, #849): the full command or label wraps in the header with status and duration at the end, and the body keeps the last `TOOL_BODY_ROWS` (6) rows behind one `… N lines above` marker. Read tools stay one line.
- Approval replaces the composer contents while the timeline stays visible.
- A full screen (`/log`, `/config`, `/providers`, `/sessions`, the model picker, `/terms`, the diff overlay) takes only the dynamic area: the committed transcript stays visible above it while the composer, footer, toasts, queue line, question panel and live timeline give way (#907). Since #920 the risk banner and a `… N pending question` marker stay above the screen, and the consent overlay is a screen too, so closing it does not reprint the scrollback. The render-once guarantee is pinned by the `onEntryRender` seam counted per entry id in `tests/tui-static-render-count.test.tsx`, with a `key`-remount probe proving the counts grow on a remount (#920).
- Full-screen lists are capped with `listRows`/`listWindow` and every row is clipped to the content width (`clipLine`), so wrapped lines cannot defeat the budget (#928): `/models`, `/providers`, `/log` and `/config` window their rows and show an `… N above/below` (or `… N more`) marker, so a 60-model list fits 80x24.
- `ctrl+x p` opens the pager for the last committed non-prompt entry (#928): the expanded text (`entryTextOf` with tools/reasoning expanded, no live-area cap) with `↑↓/j/k`, page up/down and `g/G`, esc back; the same sanitization as the transcript applies, and a row wider than the box is clipped with `…` (the transcript keeps the wrapped form). A committed tool body shows the bounded preview (`BODY_PREVIEW_CHARS`, #1036): whole bodies exist only while the turn is live.
- The model appears once, in zone 4. Version, provider, endpoint and health left the main screen; version/endpoint live in `/log`, health only as a `/log` transition.
- Footer (F12, #512, #914) is two sides of values plus a hint segment: left `provider · model · folder` — the provider is the first segment, colored through the F11 provider tint token and redacted like the model (I-03) — right `cost · budget · mode`, and the hint `/help · ctrl+o · ctrl+t · esc · <newline key>`, naming the same newline key the composer advertises (#913). The `mode:` and `budget:` labels are gone and the token counts left the footer (`footerBase` still feeds the window title and `/log`). At 100+ columns everything is one row and the row still ends with the mode; below 100 the hint gets its own second row. `footerColumns` truncates the folder with `…` and drops cost, then budget, before the mode, counting the provider toward the left side and the hint toward the single row at 100+. Only fields with a value appear, except `provider`, `model`, `mode` and the hint. `bypass` is red and also paints the input border.
- The selected completion carries the `surface` background in addition to its accent color; unselected ones stay dim (`suggestionStyle`, F12).

## Widths

| Width | Layout |
|---|---|
| 120+ | 100-column cap, 2-column indent, full model, 5-row lockup |
| 80–119 | Full width, no indent, durations, full model |
| 60–79 | 2-column indent, no durations, last model segment |
| below 60 | No indent, `ASTRO` text wordmark |

`renderTimeline` never emits a line wider than the supplied width; the property test covers 40–200. The footer is fitted by `footerColumns` (one row at 100+ columns, the hint row below 100 wraps when narrower than the hint); Ink wraps the untouched approval text if the terminal is narrower.

## States

| State | Zone 2–3 |
|---|---|
| empty | wordmark, `astro · /help for commands · /exit to quit` |
| thinking | `▸ thinking` (no counter) while the turn has produced nothing |
| streaming | the live answer growing in the timeline, then one ▸ responding line |

- #916: on a TTY outside `minimal`, the activity-line glyph is a braille spinner (`⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏`, ~80 ms per frame) while the turn is busy; non-TTY and `minimal` keep the static `▸`. Only the live (dynamic) view animates — the committed `<Static>` transcript is never touched.
| approval | question wraps above the timeline; answer line and `enter answers · ctrl+c cancels` |
| question | panel above the timeline: arrows/`1`..`N+1` move, enter decides, space toggles, esc dismisses; `/question` opens it manually |
| question (committed) | ONE line `❓ <header> → <labels>` (or `→ Unanswered` when dismissed); the question body and the option list are never rendered in the transcript; the pending live entry is ONE line `question: <header> (pending)` (shape per ADR-0035, #911) |
| error | `error: message · next step`, without the `· next step` when the cause is unknown (live line, `src/tui/error-hint.ts`) |
| done | committed user bar, entries, answer and the composer |

## Expansions and `<Static>` (#635, #595)

- Executing tools show their last `TOOL_BODY_ROWS` (6) body rows collapsed; `ctrl+o` reveals the whole body keyed by `callId`. The user `!cmd` shell entry uses the same cap and marker. Read tools keep their one line. `ctrl+t` reveals reasoning only when the provider emitted it (never a placeholder). The reasoning lives in the timeline, so a collapsed turn shows one `▸ reasoning` line and no second copy (#729).
- Every expanded body crosses `sanitizeBlockText` (ANSI, whole-block secrets, per-line sanitizing) before width measurement (I-03).
- **Decision: the flags are live-and-append-only.** `ctrl+o`/`ctrl+t` apply immediately to the live turn and to entries printed while the flag is ON. Committed turns go through Ink `<Static>` and are printed once, so a later toggle never rewrites scrollback: a turn committed expanded stays expanded, one committed collapsed stays collapsed. Reopening history is out of scope; the next turn follows the current flag.
- Verbosity (#679): `view.verbosity` is `minimal | standard | full`; `/timeline [level]` switches it at runtime and persists the project `tui.json`. `minimal` hides reasoning/tool lines and the thinking body, `standard` keeps the collapsed default, `full` expands reasoning and tool bodies.
- Rationale: `<Static>` is append-only by design; rewriting it would reparse and reflow the whole transcript and break stable scrollback. Covered by `tests/tui-timeline-wiring.test.tsx` (expanded history survives a toggle; the next live turn follows the flag).
- Cancelling with `ctrl+c` marks every `running` entry `failed`.

## Bindings

`/help` mirrors the composer, leader and approval rows below; every screen also prints its own hint line. Since #917 the text derives from the `HELP_GROUPS` table in `src/chat/commands.ts` — Session, Providers and models, Config and appearance, Attachments, Shortcuts, Approval — one `header:` line per group with the entries aligned under it, and the completion panel shows each command's group as a dim prefix between the name and the description.

| Context | Binding | Action |
|---|---|---|
| composer | `enter` | Decide once: send, or enqueue during a turn (`queue: N`); with a completion selected, apply it and send in the same press (#741); a line that exactly names a command always runs it, even when another prefix match is highlighted (#969) |
| composer | `ctrl+j` | Newline on every terminal (legacy linefeed `0x0a`, or kitty `CSI 106;5u` when negotiated) (#913) |
| composer | `shift+enter` | Newline only when the kitty protocol is negotiated (`CSI 13;2u`) (#913) |
| composer | `tab` | Complete command or `@file`; with a completion menu, applies the selection without sending |
| composer | `↑` / `↓` | Move the completion selection |
| composer | `backspace` / `delete` | Delete one character |
| composer | `ctrl+o` | Toggle tool output expansion |
| composer | `ctrl+t` | Toggle the reasoning body in the timeline |
| composer | `ctrl+c` / `ctrl+d` | Cancel the running turn and exit; a second request exits without waiting |
| leader | `ctrl+x c` | Clear the context |
| leader | `ctrl+x e` / `ctrl+x q` | Exit |
| leader | `ctrl+x m` | List models |
| leader | `ctrl+x n` | New conversation (clear the context) |
| leader | `ctrl+x l` | List saved sessions |
| leader | `ctrl+x t` | Cycle the theme |
| leader | `ctrl+x p` | Page the last committed message |
| approval | `enter answers` | Submit the typed answer |
| approval | `s approves once`, `a always approves` | Approve this call only, or the tool for the session (shell: prefix rule) |
| approval | `r rejects`, `n denies` | Reject and cancel pending approvals, or deny this one |
| approval | `tab shows diff` | Open the diff overlay when the call carries a patch |
| screens | `esc` | Close the screen or overlay |
| screens | `↑` / `↓` | Move the cursor |
| screens | `enter` | Confirm the selection |
| screens | `ctrl+c` / `ctrl+d` | Exit |
| sessions screen | `r` / `d`; `s`/`n` confirm | Rename / delete; delete confirmation |
| model picker | `tab`; `ctrl+f` | Move; favourite the current model |
| config screen | `m`; `r`; `e`; `c` / `x` | Mode menu; revoke trust; edit knob; confirm bypass / revoke |
| providers screen | `m`, `→`, `t`, `enter` | Action menu, choose model, test, activate |
| diff viewer | `j` / `k`, `page up` / `page down`, `q` | Scroll and close |
| log screen | `esc` | Back to the conversation |

- Config screen (#918): the main view is a section list — Summary, Permissions, Trust, Knobs — with a cursor (`↑`/`↓`); the box header names the active section (`Configuration · <section>`), `enter` opens the section under the cursor (it starts on Permissions, so a bare enter still opens the mode picker) and `m`/`r`/`e` jump straight to Permissions/Trust/Knobs. The summary lines stay listed under the sections.

## Error and state

- Error: `error: <message> · <next step>`, red, once, in order; the message is redacted (I-03). A fatal error prints the line and ends the session.
- State (provider activated, model changed, session resumed): gray, once per session; identical text does not repeat. A context warning (≥80%) stays inline once; repeats go to `/log`.

## /log

| Goes to `/log` | Stays inline |
|---|---|
| Session header: version, provider, model, endpoint | user and assistant messages |
| `turn completed` and the per-turn usage line | error with a next step |
| Provider health transitions | approval question and diff |
| Repeated budget, quota and context warnings | the `▸ responding` activity line (no counter) |

- `/log` opens the in-memory buffer; `/log <n>` shows the last `n` lines. Each line carries its lane (`[session]`, `[turn]`, `[health]`, `[warning]`) and is sanitized by `appendLog` (I-03). The buffer is memory-only; audit/ledger stay durable.
- `/log` is **TUI-only by decision** (#507 closed as duplicate of #514; shipped in #521): the buffer lives in the Ink app and opens a full screen, so the REPL has no screen for it — there the command exists but prints `session log: TUI only (astro · /log)` and never reaches `send` (`src/chat/repl.ts`).

## Removed states

Endpoint and health in the main screen; provider/model/mode repeated across zones; turn-complete toast; error toast duplicating the error line; per-turn status line in the conversation; step or round counters in the conversation.

## How to verify

- Zones: `tests/tui-frame.test.tsx` pins the empty and completed frames at 80 columns; `tests/tui-timeline.test.ts` covers the six states at 120, 80 and 60, owns the conservative `displayWidth <= width` guarantee for the pure renderer at every width in 40–200, and pins the #915 row spans (tool header/body, user bar, per-turn divider, live-area remap); `tests/tui-state-frames.test.tsx` pins the six states as real Ink frames at the same three widths; `tests/tui-composer-width.test.tsx` prices every rendered row at each width in 40–200 (the one exclusion is the `<Static>` welcome row, printed before the test resize), and at the band edges (40, 59, 60, 79, 80, 119, 120, 199, 200) also asserts the approval takeover — question and hint inside the composer box, every live agent row above it, the status line below — and a typed input row inside the box.
- Bindings: `tests/tui-help.test.ts` requires every token above in `/help` and in this file.
- Expansions: `tests/tui-timeline-wiring.test.tsx` covers live expansion, redaction and the append-only history; `tests/tui-tool-container.test.ts` pins the container, the full wrapped header, the six-row cap, the failed-tool pin and the per-band `contentWidth`; `tests/tui-user-bar.test.tsx` pins the user bar and the reasoning row range.

## Out of scope

Themes, mouse, new keybindings, subagent trees and image rendering.
