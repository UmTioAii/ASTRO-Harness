# TUIX rescue — block E: consents and setup

> Summary: F9 moves terms, shell consent and folder trust into one Ink screen; F10 moves the first-run setup (S1b) into the TUI.

| Covers | Does not cover |
|---|---|
| Phases F9 and F10 of `docs/tuix-rescue-roadmap.md` | Provider colors (F11) and the footer (F12) |

## F9 — terms, consent and trust in Ink

Symbols: `ttyTermsAsk` in `src/terms.ts`, `ttyShellConsentAsk` in `src/shell-consent.ts`, `trustChoice`/`trustPrompt` use in `src/tui/run.tsx`.

| Item | Rule |
|---|---|
| New screen | `src/tui/consent-screen.tsx`, one screen for terms, shell consent and folder trust, with the logo (F6) |
| Source | `TERMS_LINES` stays the single source of the terms text |
| Gate order | terms run before any write (config, session, state) |
| No TTY | identical behaviour: `TERMS_UNATTENDED_NOTICE`, no accept |
| `/terms` | the TUI command uses the same screen |
| Keys | Enter accepts, Esc declines, any other key is ignored |

RED:

1. Without a TTY nothing changes (base: `tests/tui-terms-boot.test.ts`).
2. Enter accepts, Esc declines, other keys do not accept.
3. The terms text renders once and comes from `TERMS_LINES`.

Acceptance: tests green and a manual pass in a pseudo-terminal (`script`).

Risk: medium; two Ink instances exist before the session, so the consent screen must close before the session mounts.

## F10 — setup in Ink (S1b)

Symbols: `WizardIO` in `src/chat/provider-wizard.ts`, `runSetup` and `ttySetupIO` in `src/chat/setup.ts`, the gate position in `src/tui/run.tsx`.

| Item | Rule |
|---|---|
| New screen | `src/tui/setup-screen.tsx` implements `WizardIO` |
| Flow logic | unchanged in `src/chat/setup.ts`; only the IO is replaced |
| Position | the wizard keeps its place before `ensureFirstRun`/config read (S1b §6) |
| Third flow | none; `src/tui/provider-screen.tsx` keeps owning the provider screens |
| No TTY | no question, no write, one notice line |
| Reopen | `astro setup` reopens the wizard; `--yes` accepts defaults |
| Secret | the typed key never reaches config, log, audit or a frame (I-03) |

RED:

1. A typed key value does not appear in the frame or the log.
2. The full, short and mini-setup flows follow the S1b order.
3. Without a TTY nothing is written.

Acceptance: the S1b §7 checklist green.

Risk: high; depends on F9 and F5. Mounting and unmounting two Ink instances must be tested.

## Related

- `docs/superpowers/specs/2026-11-21-setup-wizard.md` — S1b contract
- `docs/terms.md` — terms text and acceptance record
- #611 stays closed; a new issue carries this work and links it.