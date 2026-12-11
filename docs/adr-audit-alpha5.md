# ADR audit for alpha.5

Every ADR in `docs/adr/` confronted with the code at `main` (4509a854) before alpha.6 (#775): honest status, verified evidence and the fix waves this audit opens.

| Covers | Does not cover |
|---|---|
| One status row per ADR: declared status, audited status, verified `file:line` evidence and owning wave | Fixing the ADRs; the fix waves are separate PRs |
| The findings behind the waves: `blockAll` contract, one mis-cited test pin, heading and front-matter conventions | Runtime changes; no `src/` or `docs/adr/` file is edited here |

## Method

Each row was produced by grepping the symbol the ADR names and reading the line at `4509a854`; "declared" is the ADR's own status line, "audited" is what the code shows. Every `file:line` in this document was opened at the baseline before publication (CONTRIBUTING-DOCS, Verification). Where a claim could only be checked partially, the row says so.

## Status legend

| Label | Meaning |
|---|---|
| `implemented` | the decision's defining symbol exists and matches |
| `partial` | part of the decision is absent from the code |
| `not implemented` | the decision's contract is absent from the code |
| `superseded` | a later ADR replaced it; the old text explains history |
| `policy` | a rule about absence; nothing to implement, nothing violated |

## Table

`docs/adr/` holds 37 files: the template and 36 ADRs.

| ADR | Declared | Audited | Evidence | Wave |
|---|---|---|---|---|
| 0001 Ink runtime dependency | accepted | implemented | `src/tui/app.tsx:2` | W1 |
| 0002 integer ledger `schemaVersion` | accepted | implemented | `src/ledger.ts:31` | W1 |
| 0006 durable handoff artifact | accepted | implemented | `src/handoff/types.ts:75` | W1 |
| 0007 declarative model pool | accepted | implemented | `src/core/config.ts:501` | W1 |
| 0008 runtime subagent spawn | accepted | implemented | `src/spawn.ts:31`, `:414` | W1 |
| 0009 exclusive account + lock | accepted (A4 superseded by 0037) | implemented | `src/agent-lock.ts:14` | W1 |
| 0010 session repository per `session_id` | accepted | implemented | `src/chat/store.ts:12` | W1 |
| 0011 model choice filter/ranking/snapshot | accepted | implemented | `src/model-choice.ts:199` | W1 |
| 0012 call profile, thinking, forbidden params | accepted | implemented | `src/call-profile.ts:8` | — |
| 0013 budget scopes and physical cut | superseded by 0023 | implemented | `src/core/config.ts:297` | W3 (see F1) |
| 0014 loop checkpoint and no-progress | accepted | implemented | `src/loop-guard.ts:14` | — |
| 0015 compaction and output limits | accepted | implemented | `src/output-limit.ts:19` | — |
| 0016 effective identity on resume | accepted | implemented | `src/chat/agent-session.ts:184` | — |
| 0017 Bun bundled + Node launcher | accepted (0018 revised) | implemented | `package.json:8` | W1 |
| 0018 Bun as the single npm dependency | accepted | implemented | `package.json:52` | W1 |
| 0019 local credential vault | accepted | implemented | `src/vault.ts:297` | W1 |
| 0020 event-bus contract and timeline | accepted | implemented | `src/audit.ts:8` | W1 |
| 0021 persistence per event type | accepted | partial | `src/audit.ts:8`; the per-kind table was not re-verified event by event | W1 |
| 0022 event-bus ledger replay | accepted | implemented | `src/replay.ts:82` | W1 |
| 0023 billing v4 (`blockAll`, scopes) | accepted | **not implemented** | `src/core/config.ts:297`, `src/ledger.ts:16` | W1 (F3), W3 (F1) |
| 0024 effort scales, jump lock, baseline | accepted | implemented | `src/call-profile.ts:22` | W1 |
| 0025 routing rules, matrix, shadow | accepted | implemented | `src/providers/model-routing.ts:32` | W1 |
| 0026 attachments, limits, paths | accepted | implemented | `src/attachments/turn.ts:41` | W1 |
| 0027 hard-block, redaction, sandbox | accepted (0038 supersedes a clause) | implemented | `src/permissions.ts:396`, `src/core/config.ts:250-257` | W1 |
| 0028 config semver and migration | accepted | implemented | `src/core/config-migrate.ts:20` | W1 |
| 0029 global config in the ASTRO home | accepted | implemented | `src/astro-home.ts:10` | W1 |
| 0030 Simple/Control presets | accepted (0033 amends) | implemented | `src/core/config.ts:150` | W1 |
| 0031 `auto` shell with Docker | superseded by 0034 | superseded | `src/core/config.ts:250-257` | W1 |
| 0033 turn and round limits | accepted | implemented | `src/core/config.ts:313` | W1 (F3, F4) |
| 0034 host shell default, consent, audit | accepted (0038 supersedes a clause) | implemented | `src/core/config.ts:1849` | W1 (F4) |
| 0035 TUI timeline contract | accepted | implemented | `src/tui/timeline.ts:181` | W1 (F3, F4) |
| 0036 agents, handoff, resume levels | accepted | implemented | `src/handoff/children.ts:18` | — |
| 0037 per-account concurrency | accepted | implemented | `src/core/config.ts:347` | — |
| 0038 blocked shell commands ask | accepted | implemented | `src/tools/shell-policy.ts:6`, `:28` | — |
| 0040 credential export policy | proposed | policy | `src/cli.ts:212` — `vault-import` only, no export command | W1 (F4) |
| 0041 provider/model/credential lifecycle | accepted | implemented | `src/providers/removal.ts:27` | — |

## Findings

### F1 — ADR-0023 supersedes ADR-0013 with a contract the code does not have

- **ADR-0023** declares `budget { scope, limitUsd, warnAt, onExceed, hardCeilingUsd, blockAll?, allowDowngrade? }`, `weekly`, `perSession`, `perAgent` and `team.monthlyBudgetUsd`, and moves the ledger to schema 4.
- **Code**: `BudgetScope = "day" | "month" | "project" | "use-as-you-go"` (`src/core/config.ts:297`) — the ADR-0013 set — and `LEDGER_SCHEMA_VERSION = 3` (`src/ledger.ts:16`). `blockAll`, `allowDowngrade`, `monthlyBudgetUsd`, `perSession` and `perAgent` have **zero** occurrences under `src/`.
- **Consequence**: ADR-0013 is marked superseded by a decision that is not implemented, so the repository holds two truths: the superseded ADR describes today's behaviour and the accepted one describes something else.
- **Fix (W3)**: either ADR-0023 becomes `proposed`/`partial` until the slices land, or the slices are implemented. The decision belongs to alpha.6 (W3 below); #368 was the ADR-authoring issue (closed 2026-11-05, docs-only) — implementation is not yet scheduled under its own issue.

### F2 — `docs/tui-layout.md` cites a pin that lives in another file

- **Claim** (`docs/tui-layout.md:118`): `tests/tui-timeline.test.ts` "pins the per-band `contentWidth`".
- **Reality**: the only `contentWidth` assertion in the suite is `tests/tui-tool-container.test.ts:195`; `tests/tui-timeline.test.ts` has none.
- **Fix (W2)**: name the correct test file.

### F3 — headings split three ways

| Group | Files | Count |
|---|---|---|
| `## Rejected alternatives` | `0000-template` and ADRs 0001, 0002, 0006–0011, 0017–0031 | 24 |
| `## Alternatives discarded` | 0012–0016, 0034, 0036–0038, 0040, 0041 | 11 |
| no alternatives section | 0033, 0035 | 2 |

- **Decision**: `## Alternatives discarded` is the target. W1 renames the 24; 0033 and 0035 need an authored entry, not a rename, so they are a separate step of the same wave.

### F4 — front matter split three ways

| Format | Files | Count |
|---|---|---|
| one bullet per field (`- Status:`, `- Date:`, `- Issue:`/`- Issues:`, `- Related decisions:`/`- Related:`, `- Spec:`) | template and every ADR except the four below | 33 |
| `Date`/`Issue` folded into the `Status` bullet (`- Status: accepted; Date: …; Issue: …`) | 0033, 0034, 0035 | 3 |
| one inline line, no bullet (`Status: … · Date: … · Issue: …`) | `docs/adr/0040-credential-export-policy.md:3` | 1 |

- **Decision**: the template's plain bullet list is the target. W1 normalizes 0033, 0034, 0035 and 0040.

### F5 — the two findings the issue carried are already closed

Both are **false positives on `main` today**:

- **ADR-0027** line 8 now states `"auto"`/absent = `host` with per-command approval, `true`/`"docker"` requires Docker, `false` = `off` — matching `src/core/config.ts:250-257` and the derivation in `validateShell` (`src/core/config.ts:1849`).
- **ADR-0014** line 24 now reads "budget, quota or **team** limit", matching the judge gate's `teamLimits` assertions (`src/core/session.ts:548-549`; the field is `src/core/session.ts:198`).

## Fix waves

| Wave | Content | Issue |
|---|---|---|
| W1 | Template and 23 ADRs to `## Alternatives discarded`; authored alternatives for 0033 and 0035; front matter of 0033, 0034, 0035, 0040 | one PR, mostly mechanical |
| W2 | `docs/tui-layout.md:118` names the correct test file (F2) | one line |
| W3 | ADR-0023 status and scope reconciliation (F1) | alpha.6 (implementation not yet scheduled; #368 closed as ADR authoring) |

## Translation

`docs/adr/` is in English; the P7 waves (#745–#747) closed the Portuguese list. Portuguese strings inside cited code comments are code, not ADR text.
