# Terms of use

Five lines in English, shown once per version, with the acceptance recorded in `$ASTRO_HOME/state.json` (#479).

| Covers | Does not cover |
|---|---|
| Text and version, where it is asked, record format and the no-terminal path | Published web policy, telemetry or consent beyond the terms (out of scope) |

## Text (version 2)

Normative in `TERMS_LINES` (`src/terms.ts`); the list below is the copy read in the legal review and the test fails if it diverges.

1. ASTRO runs on your machine; the conversation is not sent to project servers.
2. Conversation content goes to the provider you configured and follows its policy.
3. Tools run with the permissions you grant; review every approval.
4. Tokens and API calls are billed by the provider, on your account.
5. The software is provided as is, without a guarantee of results.

No network: the text lives in the repository and is never fetched. `TERMS_VERSION` rises when the text changes and makes the next interactive session ask again.

## Where it appears

| Surface | Behaviour |
|---|---|
| `astro` (TUI) | first run: the consent screen (F9) shows the five lines with the logo and **only Enter (empty line) accepts**; any other answer — including a space and EOF — declines, prints the reason and exits 1 without writing config, session or state |
| `astro chat` with a TTY | the same question, before any write and before the REPL readline (`bootChat` in `src/chat/boot.ts`); declining exits 1 without opening a session |
| `astro chat` without a TTY (piped stdin, CI) | it does not ask: one warning on stderr and the session continues, without recording acceptance; the REPL readline is born after the gate |
| `astro run`, `eval`, `bench`, `serve` | they never consult the terms: a non-interactive run is never blocked |
| `astro setup` | it does not ask the terms: an explicit configuration command (like `config migrate`); it writes the missing layer and, without a TTY, neither asks nor writes |
| `/terms` (TUI and REPL) | opens the consent screen with the full text, current version and the acceptance date, or "not yet accepted"; an unreadable `state.json` becomes a warning that cites only the path and the session continues |

The TUI gate uses one Ink consent screen (F9) before the app mounts; the `chat` path keeps one readline at a time on `process.stdin`, because two terminal `Interface`s on the same stream fight over the same chunk and the gate's `close()` pauses stdin.

Without an interactive channel the choice is **continue with a warning**, not to decline: the terms are a reading record, and declining would break every `run`/CI without offering a way to accept. The acceptance stays pending until the first interactive session; meanwhile `/terms` shows the state and the TUI asks.

## Record

`$ASTRO_HOME/state.json` (state, not configuration), next to `trust` and `migrations`:

```json
{ "terms": { "version": "2", "acceptedAt": "2026-11-20T12:00:00.000Z" } }
```

| Field | Rule |
|---|---|
| `version` | accepted short version (`TERMS_VERSION`); absent = never accepted |
| `acceptedAt` | ISO date (`toISOString()`) of the acceptance |

- Only the version and the date: no credential, path, name or machine identifier.
- Atomic write (tmp + rename) with `0600`; directory `0700` on POSIX — created that way and, if it already existed with another mode, adjusted on a best-effort basis (on Windows the profile ACL applies); an absent `state.json` or one without `terms` stays valid.
- The acceptance is recorded only here: it generates no audit line in this version — unlike `trust.decision` (`src/trust.ts`), there is no acceptance event, by scope choice of #479.
- The same version does not ask again; a new version asks and replaces the record. A decline never writes: an existing `state.json` stays byte for byte identical; the acceptance preserves `trust` and `migrations`.
- An invalid record (unknown field, empty version, non-ISO date) is an error that cites only the path, never the content.
- On boot, an invalid record ends with an error (there is no way to record a trustworthy acceptance); in `/terms` the same error becomes a warning and the session continues.

## Shell risk consent (#599)

The shell runs on the user's machine with the user's authority (ADR-0034), so the risk
is acknowledged once at the same gate as the terms. `SHELL_CONSENT_LINES`
(`src/shell-consent.ts`) is the normative text; the list below is its copy.

1. The shell runs on your machine with your authority, outside a container.
2. A model-requested command needs your approval unless a shell rule allows it.
3. The allowlist, the scanner and the hard-blocks are guardrails, not a guarantee.

| Surface | Behaviour |
|---|---|
| `astro` / `astro chat` with a TTY | after the terms, asks once per version; only Enter accepts |
| Decline | nothing is written and the shell stays off for the session; the next interactive start asks again |
| No TTY (`run`, `eval`, CI) | never asks and never writes; the per-command approval gate remains the control |
| `/terms` | shows the shell consent status next to the terms status |

Recorded in `$ASTRO_HOME/state.json` next to `terms`, with the same atomic write
(`0600`, directory `0700` on POSIX):

```json
{ "shell": { "version": "1", "acceptedAt": "2026-11-23T12:00:00.000Z" } }
```

Only version and date. The record itself is the audit trail: no event per acceptance,
the same scope choice as #479, while each shell decision emits `host_shell.decision`
with a command hash, effect and origin. Bumping `SHELL_CONSENT_VERSION` asks again.

## Pending items

- A legal review of the text above is mandatory before publishing (#479 PR checklist).
- Revoking the acceptance has no command: deleting the `terms` field from `state.json` makes the TUI ask again.