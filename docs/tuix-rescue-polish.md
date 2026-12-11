# TUIX rescue — block F: color, footer and closing

> Summary: F11 assigns each provider an identity color, F12 reduces the footer to values, F13 closes the spec acceptance with evidence.

| Covers | Does not cover |
|---|---|
| Phases F11, F12 and F13 of `docs/tuix-rescue-roadmap.md` | Everything before them |

## F11 — provider color themes

Symbols: `src/tui/theme.ts` (new `providerTint`), `src/tui/model-picker.tsx`, `src/tui/provider-screen.tsx`, the model segment of `src/tui/footer.ts`.

| Item | Rule |
|---|---|
| Palette | hybrid: vendor prefix in the picker/footer, provider id in the provider screen, `tui.json` override, SHA-256 fallback; table and rules in `docs/tui-identity.md` (tuix-rescue D5, #866) |
| Reserved | no provider color equals `error`, `warning` or the `bypass` token (F5) |
| Contrast | asserted on the three themes |
| Terminals | more than six providers need hex (truecolor); old conhost falls back to ANSI |

RED:

1. A provider color colliding with a semantic color fails.
2. Minimum contrast holds on the three themes.
3. The ANSI fallback path is covered.

Acceptance: tests green; the palette is approved in D5 (#866).

Risk: low to medium.

## F12 — footer and suggestions

Symbols: `src/tui/footer.ts`, `src/tui/composer.tsx`, the footer block in `src/tui/app.tsx`.

| Item | Rule |
|---|---|
| Layout | left: model and folder; right: cost, budget, mode |
| Labels | removed (`modo:`, `budget:`); the meaning lives in `/help` |
| Suggestions | the selected suggestion is highlighted by background, not by color alone |

RED: the footer at 60 columns does not wrap; the selected suggestion carries the surface background.

Acceptance: #512 closes with the snapshot approved.

Risk: low.

## F13 — closing checklist

Issue: a final issue that links every phase PR. Evidence per line, no assertion without a test or a captured frame.

| Check | Evidence |
|---|---|
| snapshots at 120, 80 and 60 for the six states | F1, F7, F8, F12 |
| property test 40-200 columns | `tests/tui-timeline.test.ts` |
| no step, round or tool counter in any rendered state | asserted on rendered output |
| a turn with 3 tools moves `running → ok/failed` without reflow above | F3, F7 |
| `ctrl+o` expands a tool body with the secret redacted (I-03) | F7 |
| `ctrl+t` shows reasoning when it exists and no line when it does not | F3, F8 |
| approval takes over zone 3 and the timeline stays readable | F12 (composer zone); the F9 consent screens reuse the same overlay contract |
| 60 columns never wraps | F1, F6, F12 |
| `banner.tsx` gone and `src/tui/app.tsx` under 400 lines | F3; `src/tui/banner.tsx` is already absent at `fbed3ab0`, so only the app.tsx budget needs evidence |
| live area capped and single source | F2, F3 |

Docs: `docs/tui-layout.md` and ADR-0035 updated with the final contract.