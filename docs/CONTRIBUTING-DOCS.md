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
| 4 | Internal references always by ID: `#62`, `F-03`, `I-03`, `D-18`, `src/core/session.ts:22`. |
| 5 | Target size: `README.md` up to 200 lines; each `docs/` doc up to 150; roadmap in tables, without running text per item. |
| 6 | No emojis, no marketing, no "let's", no "our"; direct, impersonal language. |
| 7 | Every roadmap item has: ID, title, phase, status (`completed` \| `in progress` \| `planned` \| `blocked`), issue (`#n`) and dependencies. |
| 8 | Dates only when there is a verifiable event (merge, release). |
| 9 | Everything in the repository is written in English: `README.md`, every doc in `docs/`, code comments, UI strings and error messages. Portuguese is used only for chat explanations to the maintainer (see `AGENTS.md`, Documentation). Sole tracked exception: the alpha.5 planning set (`docs/alpha.5-roadmap.md` and `docs/superpowers/specs/2026-11-21-*.md`) stays in Portuguese until the P7 translation (#606). |

## Verification

- Before opening the PR, check that the citation exists at the cited point (path and line).
- What was not verified at the source goes in a "to verify" section, not in the body of the document as fact.