# S1b — Setup wizard (first run)

> Objective: the first run creates all the config, once, layer by layer, without writing anything silently or stalling the machine without a TTY.

- Status: implemented (alpha.5 P0, #611 via #627; shipped in #903)
- Date: 2026-11-21
- ADR: no new one; follows ADR-0028 (layers and precedence) and ADR-0033 (profile)
- Depends on: S1 (#594, profile and limits)
- Owner files: `src/tui/run.tsx`, `src/core/config.ts`, `src/chat/provider-wizard.ts`,
  `src/tui/provider-screen.tsx`

## 1. Contract

The wizard is the **only** path that creates config on the first run. No other step
writes config silently. It runs whenever the layer does not exist yet, and never overwrites
an existing layer.

## 2. When it runs, per layer

| State | What happens |
|---|---|
| no global config **and** no project config | full wizard |
| global exists, project does not | project mini-setup (profile + trusted folder), reusing the global providers |
| project exists | does not run; never overwrites |

## 3. Flows

**Full:** terms → profile → provider → model → key → TUI.

**Short** (provider came from the environment): terms → profile → TUI, with the line
*"usando `<provider>` de `$OPENROUTER_API_KEY` — trocar?"* and a key to fall into the full
flow.

**Precedence between variables:** the catalog order, and the wizard always says which one it
chose. It never chooses silently between two.

## 4. Without TTY

Without a TTY (CI, pipe, `astro run` in a script) it asks nothing: one warning line, defaults in
memory, **no writes**. `astro setup` reopens the wizard; `--yes` accepts the defaults in a
terminal.

## 5. What each layer gains

| Layer | Content |
|---|---|
| global (`$ASTRO_HOME/config.json`) | providers, models and `credentialRef` |
| project (`astro.config.json`) | `preset` and the chosen model |
| key | vault (DPAPI on Windows, `0600` file on POSIX) or `credentialRef` for the environment — **never** in the config, in neither layer (I-03) |

## 6. Mandatory integration

- The wizard absorbs `ensureFirstRunConfig` (#559) and runs in the same position as the terms
  gate (`src/tui/run.tsx:212`, before `ensureFirstRun()`). If it runs later, it will never see
  "no config" — another step has already created it.
- **Do not create a third provider flow.** There are already two: the linear wizard of
  `/provider add|edit` (`src/chat/provider-wizard.ts`, used by the REPL) and the full TUI
  screen (`src/tui/provider-screen.tsx`). The setup **reuses** the first, and the second starts
  calling it.

## 7. Acceptance

- [ ] First run with no global and no project config opens the full wizard, in that order.
- [ ] The wizard absorbs `ensureFirstRunConfig` (#559) and runs before `ensureFirstRun()`, at
      the position of the terms gate.
- [ ] Global present and project absent opens only the mini-setup and does not touch the global.
- [ ] Project present opens no wizard and overwrites nothing.
- [ ] Without TTY: no question, no write, one warning line, defaults in memory.
- [ ] `astro setup` reopens the wizard; `--yes` accepts the defaults in a terminal.
- [ ] Provider coming from the environment generates the short flow and the option to switch.
- [ ] No key appears in `astro.config.json`, in the global, in a log or in the audit (I-03).
- [ ] The TUI full screen calls the existing wizard; there is no third implementation.

## 8. Out of scope

New model catalog (S3), TUIX (S5), turn limits (S1), new providers.
