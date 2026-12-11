# TUIX question tool and timeline identity

> Objective: let the model ask the user structured questions during a turn, and give every timeline content type a visual identity, reusing the TUIX zones and the F2 live-area budget.

- Status: implemented (Q1–Q5 merged; Q6 docs); Issue: #739
- Depends on: ADR-0035 (timeline contract), #726 (live-area cap), F5 (theme tokens)
- Owner files: `src/tools/question.ts` (new), `src/chat/turn-events.ts`, `src/tui/timeline-store.ts`, `src/tui/timeline.ts`, `src/tui/question-panel.tsx` (new), `src/tui/turn.ts`, `docs/tui-layout.md`

## 1. Why

The model cannot ask a structured question: the only channel is free text, which the user answers by typing. Governance decisions (which environment, which runtime, confirm a destructive plan) arrive late and ambiguous. The timeline, meanwhile, renders every content type as plain text with a glyph, so a busy turn reads as a log instead of a conversation.

## 2. Tool contract

```
question({ questions: [{ question, header, options: [{label, description}], multiple? }] })
  → { answers: string[][] }
```

| Field | Rule |
|---|---|
| `questions` | non-empty array; one call may ask several questions, answered in order (`q0`, `q1`, …) |
| `header` | ≤30 display columns, the panel title; longer is a classified error |
| `question` | the full question, rendered under the title |
| `options` | 2–4 entries; `label` ≤5 words, `description` one short line |
| `multiple` | optional; turns the field into a multi-select |
| `answers` | one array of chosen labels per question; empty = unanswered |

The free-text slot is **ours**: the panel always appends `N+1 · other…`, and the tool description forbids the model from creating a free-form option. A recommended option goes first with `(Recommended)` appended to its label.

## 3. Events and store

`TurnEvent` gains `{ kind: "question"; turnId; id; header; question; options; multiple }` and `{ kind: "question.end"; turnId; id; answer }`. `TimelineTurnStore` maps `question` to an entry with **priority 0** (pinned): a pending question is never clipped by the live-area cap, exactly like a failed tool or an error (ADR-0035, #726). `question.end` stores the chosen labels on the entry, so the committed turn shows what was asked and what was answered.

## 4. Result text (pure)

```
User has answered your questions: "Use Docker?"="yes, use Docker (Recommended)",
"Which runtime?"="Unanswered". You can now continue with the user's answers in mind.
```

Unanswered is explicit. The function is pure and unit-tested; no answer reaches a log, audit or ledger (I-03). The user prompt is never persisted, only `taskHash` — the free-text answer follows the same rule: as tool output it takes the standard sanitized output path (model context/artifact) and is never written to a log, audit or ledger.

## 5. Panel

The panel is the **first dynamic block**: above the live timeline, below the committed `<Static>`. Its height is priced through `estimateRows` (`4 + wrapped rows of question and description`), so the live body shrinks and nothing above reflows (ADR-0035).

```
╭─ Question ───────────────────────────────────────────╮
│ Use Docker to run the tests?                         │
│ Build takes 4 min on the host; in Docker, 40 s.     │
│                                                      │
│   ❯ 1 · yes, use Docker (Recommended)                │
│     2 · no, stay on the host                         │
│     3 · show me both timings first                   │
│     4 · other… (type and Enter)                      │
╰────────────────────────────────────────────────────────╯
```

| Key | Action |
|---|---|
| ↑ ↓ | move the cursor |
| Enter | decide; on `N+1` opens the free-text line |
| `1`..`N+1` | jump straight to that option |
| space | toggle in multi-select |
| esc | dismiss: `{ choice: [], text: "" }`, turn continues |

Option indices `1..N+1` are enumerated choices, not progress counters: the counter rule (ADR-0035, alpha.5 §4) forbids step/round/tool counters in rendered output, and an option list is none of those. Key handling is mode-scoped: while the panel is open it owns `esc` (dismiss); in the composer, `ctrl+c` cancels the turn (binding table in `docs/tui-layout.md` is the authority).

Mouse selection is optional and only if Ink mouse tracking is enabled at `render`; keys are the guaranteed contract.

## 6. Timeline identity (option A)

| Content | Treatment |
|---|---|
| execution (`run_command`, `write_file`, `edit`, user `!cmd`) | bordered container: full command, status, duration, capped body with a marker |
| read tools | one line |
| reasoning | accent header `▸ reasoning · 2.1s`, muted body, collapsed by default, no line when the provider emits none |
| answer | plain text, selectable and pasteable; no box |
| user message | accent bar at column 0, bold, one blank line before the turn |

This amends the TUIX spec §2, principle 2 exception: a bordered container is allowed for execution and for the question panel; the conversation itself stays text.

Q5 ships the committed question entry identity: once `question.end` arrives, the entry shows what was asked and one `→ answer` line (or `→ Unanswered`). The execution containers, the user bar and the reasoning shape of the table above are owned by F7/F8.

## 7. Invariants

I-01: `question` is in the default tool allowlist (D-07) and a permission action `question` gates its execution, like every tool. I-03/I-04: every dynamic string crosses `sanitizePromptText` before width measurement, and the answer is tool output, audited as a sanitized event with no content. ADR-0035/#726: a pending question and a refusal are pinned, never clipped by the live-area cap. I-19: a dismissal is a graceful stop with a classified `question_dismissed` result, never a crash.

## 8. Out of scope

Mouse without Ink mouse tracking; a third question flow (the panel is the only one); theming beyond the tokens F5 defines; subagent questions; i18n.

## 9. Phases

| Phase | Scope | Depends on | Issue |
|---|---|---|---|
| Q1 | tool schema, `question` permission action, default allowlist, input validation | — | #809 |
| Q2 | `question`/`question.end` events, store entry with priority 0, pure result text | Q1 | #823 |
| Q3 | panel component: title, description, options, keys, free-text slot, multi-select, dismissal | Q2 | #833 |
| Q4 | wiring in `turn.ts` and `run.tsx`, budget pricing of the panel, `/question` for a manual test | Q3 | #838 |
| Q5 | committed question entry identity (`→ answer` / `→ Unanswered`); execution boxes, reasoning color, answer text and user bar stay F7/F8 | Q2 + F5 | #841 |
| Q6 | spec amendment, ADR-0035, `docs/tui-layout.md` | Q5 | #843 |

Each phase is one issue, one branch from `origin/main`, RED before GREEN, PR ≤400 lines, double review.

## 10. Acceptance

See the acceptance checklist of #739: schema and validation, pinned entry, panel keys and free-text slot, budget-priced height, pure result text, dismissal behaviour, visual identity, snapshots at 120/80/60 for every panel state, 60 columns without wrapping, and docs updated in the same PR.
