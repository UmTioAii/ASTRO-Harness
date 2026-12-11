# Documentation standard

Goal: define the format of all documentation published in the repository.

| Covers | Does not cover |
|---|---|
| `README.md` and files under `docs/` | Source code and comments |
| Format, size, references and tone | The technical content of each document |

## Rules

| # | Rule |
|---|---|
| 1 | Every document starts with a **goal** line and a **scope** table (what it covers, what it does not). |
| 2 | Prefer a table over prose for comparisons, IDs, variables and status. |
| 3 | One concept per section. No paragraph longer than 4 lines. |
| 4 | Internal references always by stable ID (`#62`, `F-03`, `I-03`, `D-18`, `ADR-0007`) or by file path without line number (`src/core/session.ts`) — never `file:line` (AGENTS.md, review-checklist). |
| 5 | Target size: `README.md` up to 200 lines; each `docs/` doc up to 150; roadmap in tables, without running text per item. |
| 6 | No emojis, no marketing, no "let's", no "our"; direct, impersonal language. |
| 7 | Every roadmap item has: ID, title, phase, status (`completed` \| `in progress` \| `planned` \| `blocked`), issue (`#n`) and dependencies. |
| 8 | Dates only when there is a verifiable event (merge, release). |
| 9 | Everything in the repository is written in English: `README.md`, every doc in `docs/`, code comments, UI strings and error messages. Portuguese is used only for chat explanations to the maintainer (see `AGENTS.md`, Documentation). Grandfather exception (legacy, do not extend): ADRs `0001`–`0031` keep their Portuguese slugs (only `0000-template.md` and `0033+` are English) and the two plans `2026-11-01-roadmap-execucao-issues-abertas.md` / `2026-11-01-frente-a-catalogo-de-modelos.md` keep their Portuguese file names — renaming would break links from issues, PRs and other docs. Every new file is English-only. |

## Verification

- Before opening the PR, check that the citation exists at the cited point (path and line).
- What was not verified at the source goes in a "to verify" section, not in the body of the document as fact.