# TUIX rescue — block C: identity

> Summary: F5 moves every color to theme tokens and F6 replaces the 3-row logo with a 5-row lockup drawn on a pixel grid.

| Covers | Does not cover |
|---|---|
| Phases F5 and F6 of `docs/tuix-rescue-roadmap.md` | Provider color assignment (F11), which reuses these tokens |

## F5 — theme tokens

Symbols: `ThemeColors`, `getThemeColors` in `src/tui/theme.ts`; call sites in `src/tui/markdown.tsx` and `src/tui/diff-viewer.tsx`.

| Item | Rule |
|---|---|
| Token set | `text`, `muted`, `surface`, `border`, `accent`, `success`, `warning`, `error`, `bypass`, `userBar`, `toolBar`, `reasoning`; `bypass` is the red of bypass mode and is reserved, so no provider tint may take it (F11) |
| Hard-coded colors | removed from `src/tui/markdown.tsx` and `src/tui/diff-viewer.tsx`; only `src/tui/theme.ts` may name a raw color |
| Themes | light and contrast gain the full token set |
| Contrast | minimum contrast asserted on all three themes |

RED: a test that fails when any `src/tui` file outside `src/tui/theme.ts` names `cyan`, `gray` or `green`.

Acceptance: the test green; no raw color outside the theme file.

Risk: low.

## F6 — 5-row logo lockup

Symbols: `LOGO` in `src/tui/timeline.ts`; new `src/tui/logo.tsx` and `src/tui/logo-grid.ts`.

| Item | Rule |
|---|---|
| Shape | emblem and `ASTRO` wordmark share one 5-row baseline, both drawn on a pixel grid with `▀ ▄ █` |
| Bands | 60 columns and above: 5-row lockup; below 60: the word `ASTRO` only |
| Placement | empty state (exists today), terms screen (F9), setup screen (F10), provider screen |
| Glyphs | no ambiguous glyph in the grid (`●`, `•` are out); a width test guards the half-blocks on Windows Terminal |

RED:

1. Every lockup row measures the same width with `displayWidth`.
2. Emblem and wordmark share the cap height and the baseline.
3. 60, 80 and 120 columns wrap nothing.

Acceptance: tests green and the visual approved by the maintainer (tuix-rescue D4).

Design detail (tokens, spacing, glyphs, grid) lives in `docs/tui-identity.md`, written in this phase.

Risk: medium; the grid is hand-drawn.

## Related

- `docs/tui-identity.md` — token table, spacing and the lockup grid
- ADR-0001 — Ink/React are the only runtime dependencies