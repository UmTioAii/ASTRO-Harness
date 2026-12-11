# TUI identity

Theme tokens, their per-theme values, the contrast contract (F5, #808), the 5-row logo lockup grid (F6, #846) and the provider palette (tuix-rescue D5, #866).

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

## Provider palette (tuix-rescue D5)

The model picker and the footer tint a model by its vendor prefix (`anthropic/...`); the provider screen tints by the provider id. A missing key falls back to a hue derived from the key (SHA-256, fixed saturation/lightness). `tui.json` overrides any key through `providerTint`; precedence is override, curated vendor, curated provider, fallback.

| Key | Color | Applies to |
|---|---|---|
| `openai` | `#10A37F` | provider id and `openai/` models |
| `nvidia` | `#76B900` | provider id |
| `openrouter` | `#8B5CF6` | provider id |
| `codex` | `#38BDF8` | provider id |
| `anthropic` | `#D97757` | `anthropic/` models and a custom provider id |
| `deepseek` | `#4D6BFE` | `deepseek/` models and a custom provider id |
| `minimax` | `#D946EF` | `minimax/` models and a custom provider id |
| `opencode` | `#94A3B8` | a custom provider id |

`google`, `mistral` and `xai` use the fallback until a later palette change. No provider color may equal `error`, `warning` or `bypass`; F11 asserts the collisions and the contrast on dark, light and contrast. Override values are `#RRGGBB` or an ANSI color name; hex is the truecolor path, ANSI the old-conhost fallback. `providerTint` values are validated against both formats and the reserved tokens; a rejected value falls back to the curated color.

On the light theme a curated color below 3:1 against white is darkened until it passes, keeping the hue; `nvidia`, `codex` and `opencode` are darker there than the table value. The contrast test asserts at least 3:1 on the three themes.

Without truecolor (`COLORTERM` not `truecolor`/`24bit` and no Windows Terminal, VS Code, iTerm or Apple Terminal marker) the resolver returns an ANSI name from the eight colors no token reserves: `green`, `greenBright`, `cyan`, `cyanBright`, `magenta`, `magentaBright`, `blue`, `blueBright`. `tui.json` `providerTint` is validated on load and save; malformed or reserved values are dropped, and a hex override is adjusted like the curated colors so it stays above 3:1.

## Logo lockup

Five rows shared by the star emblem and the `ASTRO` wordmark (tuix-rescue D4, #846), drawn on the pixel grid with `▀ ▄ █` and spaces:

| Property | Value |
|---|---|
| Rows | 5, one baseline |
| Emblem | columns 1-5 (star) |
| Gap | 2 columns |
| Wordmark | `ASTRO`, 3-column letters |
| Display width | 43 conservative columns (ambiguous half blocks count two) |
| Band | 60 columns and above; below 60 the plain `ASTRO` word |
| Color | `accent` in Ink; the timeline empty state draws plain text |

`src/tui/logo-grid.ts` owns the rows, `src/tui/logo.tsx` renders them for Ink screens (F9/F10 and the provider screen) and `renderTimeline` draws them in the empty state.

## Consumers

- `src/tui/markdown.tsx` — headings and inline code use `accent`; the code-block border uses `border`.
- `src/tui/logo.tsx` — the 5-row lockup uses `accent` (F6).
- `src/tui/diff.ts`, `src/tui/diff-viewer.tsx` — additions use `success`, removals `error`, hunks `accent`.
- F7 (execution containers), F8 (user bar), Q5 (timeline identity) and F11 (provider tints) consume these tokens; F11 may never assign `bypass`.

Related: ADR-0035 (timeline zones), `docs/tui-layout.md`.
