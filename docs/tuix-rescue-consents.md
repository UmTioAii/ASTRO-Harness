# TUIX rescue — block E: consents and setup

> Summary: F9 moves terms, shell consent and folder trust into one Ink screen; F10 moves the first-run setup (S1b) into the TUI.

| Covers | Does not cover |
|---|---|
| Phases F9 and F10 of `docs/tuix-rescue-roadmap.md` | Provider colors (F11) and the footer (F12) |

## F9 — terms, consent and trust in Ink

Symbols: `src/tui/consent-screen.tsx`, `src/tui/consent.tsx`, `src/tui/consent-bridge.ts`; the `chat` path keeps `ttyTermsAsk`/`ttyShellConsentAsk` and the trust gate keeps `trustChoice`/`trustPrompt`.

| Item | Rule |
|---|---|
| New screen | `src/tui/consent-screen.tsx`, one screen for terms, shell consent and folder trust, with the logo (F6) |
| Source | `TERMS_LINES` stays the single source of the terms text |
| Gate order | terms accepted before the first write of anything (config, session, state, vault) — S1b §3 order applies: terms → profile → provider → model → key |
| No TTY | identical behaviour: `TERMS_UNATTENDED_NOTICE` printed without any accept and nothing written; today that notice comes from the `astro chat` path, and F9 must render it from the Ink path too |
| `/terms` | the TUI command uses the same screen |
| Terms keys | only the empty line (Enter) accepts; space, any other answer and EOF decline and exit without writing config, session or state (`termsChoice`) |
| Shell consent keys | only the empty line (Enter) accepts; anything else declines, writes nothing and leaves the shell off for the session (`shellConsentChoice`) |
| Trust keys | unchanged accept set (`s`, `sim`, `y`, `yes`; the prompt now renders `[y/N]`), and a modified key (Ctrl/Meta, including Ctrl-S/Ctrl-Y) never accepts: only those trust the folder; Enter does not trust and deny stays the default (I-11) |

RED:

1. Without a TTY nothing changes (base: `tests/tui-terms-boot.test.ts`).
2. Terms: Enter accepts, any other answer (including space and EOF) declines without writing.
3. Shell consent: Enter accepts, anything else declines and the shell stays off.
4. Trust: Enter does not trust the folder; only `s`/`y` does.
5. The terms text renders once and comes from `TERMS_LINES`.

Acceptance: tests green and a manual pass in a pseudo-terminal (`script`).

Risk: medium; two Ink instances exist before the session, so the consent screen must close before the session mounts.

## F10 — setup in Ink (S1b)

Symbols: `WizardIO` in `src/chat/provider-wizard.ts`, `runSetup` in `src/chat/setup.ts`, the Ink setup screen and runner in `src/tui/setup-screen.tsx`/`src/tui/setup-ink.ts`, the gate position in `src/tui/run.tsx`; the CLI keeps `ttySetupIO`.

| Item | Rule |
|---|---|
| New screen | `src/tui/setup-screen.tsx` implements `WizardIO` |
| Flow logic | unchanged in `src/chat/setup.ts`; only the IO is replaced |
| Position | the wizard keeps its place before `ensureFirstRun` and before the first write (S1b §6) |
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