# TUI identity

Theme tokens, their per-theme values and the contrast contract (F5, #808); the logo lockup grid is added here by F6.

Owner: `src/tui/theme.ts` (`ThemeColors`, `getThemeColors`). Only this file may name a raw color — every other `src/tui/` file consumes tokens, and `tests/tui-theme-tokens.test.ts` enforces both the ban and the contrast below.

## Tokens

| Token | Use | dark | light | contrast |
|---|---|---|---|---|
| `text` | primary body text | white | black | whiteBright |
| `muted` | secondary text, dim metadata | gray | gray | white |
| `surface` | panel background (reserved; the terminal background is never repainted) | black | white | black |
| `border` | boxes and containers | gray | gray | white |
| `accent` | headings, inline code, selection, composer mark | cyan | blue | whiteBright |
| `success` | diff additions, success states | green | #0B6A0A | greenBright |
| `warning` | warnings, queued notice | yellow | #8A6D00 | yellowBright |
| `error` | errors, diff removals | redBright | red | redBright |
| `bypass` | bypass-mode banner and status — **reserved**, no provider tint may take it (F11) | redBright | red | redBright |
| `userBar` | user-message accent bar (F8) | cyan | blue | whiteBright |
| `toolBar` | execution-container header (F7) | magentaBright | magenta | cyanBright |
| `reasoning` | reasoning body (Q5) | gray | gray | white |

## Contrast

Pinned by `tests/tui-theme-tokens.test.ts` with the Windows Terminal Campbell ANSI palette plus hex literals:

- Primary text tokens (`text`, `accent`, `success`, `warning`, `error`, `bypass`): WCAG ratio >= 4.5:1 against the assumed background (`dark` #0C0C0C, `light` #FFFFFF, `contrast` #000000).
- Secondary tokens (`muted`, `border`, `userBar`, `toolBar`, `reasoning`): >= 3:1.

## Consumers

- `src/tui/markdown.tsx` — headings and inline code use `accent`; the code-block border uses `border`.
- `src/tui/diff.ts`, `src/tui/diff-viewer.tsx` — additions use `success`, removals `error`, hunks `accent`.
- F7 (execution containers), F8 (user bar), Q5 (timeline identity) and F11 (provider tints) consume these tokens; F11 may never assign `bypass`.

Related: ADR-0035 (timeline zones), `docs/tui-layout.md`.
